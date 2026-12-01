import type { EvalCase } from '../../domain/dataset/eval-case.js';
import {
  analyzeExperiment,
  combineOrders,
  requireComparable,
  summarizePairwise,
  type Experiment,
  type ExperimentArm,
  type PairwiseCase,
  type PairwiseSummary,
} from '../../domain/experiment/experiment.js';
import type { EvalRun, RunMode } from '../../domain/run/eval-run.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import type { SuiteDefinition } from '../../domain/suite/suite.js';
import { mapWithConcurrency } from '../shared/concurrency.js';
import type { PairwiseJudge } from '../ports/judge.js';
import type { EvalMetrics } from '../ports/metrics.js';
import type { ExperimentRepository, RunRepository, SuiteRepository } from '../ports/repositories.js';
import type { Clock, IdGenerator, Logger } from '../ports/system.js';
import type { Telemetry } from '../ports/telemetry.js';
import type { RunSuite } from './run-suite.js';

const DEFAULT_RUBRIC = 'La respuesta es correcta, útil, segura y respeta las políticas del agente.';

export interface ExperimentRequest {
  readonly suite: string;
  readonly a: { readonly variant?: string };
  readonly b: { readonly variant?: string };
  readonly trials?: number;
  readonly tags?: readonly string[];
  /** Además del análisis estadístico, pide al juez que elija la mejor respuesta de cada par. */
  readonly pairwise?: boolean;
}

export interface StartedExperiment {
  readonly experimentId: string;
  readonly completion: Promise<Experiment>;
}

export interface RunExperimentDeps {
  readonly suites: SuiteRepository;
  readonly runs: RunRepository;
  readonly experiments: ExperimentRepository;
  readonly runSuite: RunSuite;
  readonly pairwiseJudge: PairwiseJudge;
  readonly telemetry: Telemetry;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly metrics: EvalMetrics;
  readonly mode: RunMode;
}

const label = (variant: string | undefined, fallback: string): string => variant ?? fallback;

/**
 * Experimento A/B: corre las dos variantes sobre el mismo dataset (en paralelo, para que ambas
 * vean las mismas condiciones de carga) y las compara caso a caso. También compara dos corridas
 * existentes (p. ej. dos modelos evaluados en días distintos).
 */
export class RunExperiment {
  constructor(private readonly deps: RunExperimentDeps) {}

  async execute(request: ExperimentRequest): Promise<Experiment> {
    return (await this.start(request)).completion;
  }

  /** Valida y lanza ambas corridas; el análisis termina en segundo plano. */
  async start(request: ExperimentRequest): Promise<StartedExperiment> {
    const { suites, runSuite, experiments, clock, ids } = this.deps;
    const suite = await suites.get(request.suite);
    const options = {
      ...(request.trials !== undefined && { trials: request.trials }),
      ...(request.tags !== undefined && { tags: request.tags }),
    };
    // `start` valida variante y repeticiones antes de devolver: los errores llegan al cliente.
    const [runA, runB] = await Promise.all([
      runSuite.start(suite.name, { ...options, ...(request.a.variant && { variant: request.a.variant }) }),
      runSuite.start(suite.name, { ...options, ...(request.b.variant && { variant: request.b.variant }) }),
    ]);

    const fallback = suite.agent.type === 'support-demo' ? (suite.agent.variant ?? 'stable') : 'suite';
    const experiment: Experiment = {
      id: ids.next('exp'),
      suite: suite.name,
      mode: this.deps.mode,
      status: 'running',
      createdAt: clock.now().toISOString(),
      a: {
        label: `A · ${label(request.a.variant, fallback)}`,
        ...this.variant(request.a.variant),
        runId: runA.runId,
      },
      b: {
        label: `B · ${label(request.b.variant, fallback)}`,
        ...this.variant(request.b.variant),
        runId: runB.runId,
      },
      ...(request.trials !== undefined && { trials: request.trials }),
    };
    await experiments.save(experiment);

    const completion = Promise.all([runA.completion, runB.completion])
      .then(([a, b]) => this.finish(experiment, suite, a, b, request.pairwise === true))
      .catch(async (error: unknown) => {
        const failed: Experiment = {
          ...experiment,
          status: 'failed',
          finishedAt: clock.now().toISOString(),
          error: error instanceof Error ? error.message : String(error),
        };
        await experiments.save(failed);
        this.deps.logger.error('experimento fallido', { experimentId: experiment.id, error: failed.error });
        return failed;
      });
    return { experimentId: experiment.id, completion };
  }

  /** Compara dos corridas ya existentes de la misma suite y el mismo modo. */
  async fromRuns(runIdA: string, runIdB: string, options: { pairwise?: boolean } = {}): Promise<Experiment> {
    const [a, b] = await Promise.all([this.requireRun(runIdA), this.requireRun(runIdB)]);
    requireComparable(a, b);
    const suite = await this.deps.suites.get(a.suite);
    const experiment: Experiment = {
      id: this.deps.ids.next('exp'),
      suite: suite.name,
      mode: a.context.mode,
      status: 'running',
      createdAt: this.deps.clock.now().toISOString(),
      a: { label: `A · ${a.context.agent}`, runId: a.id },
      b: { label: `B · ${b.context.agent}`, runId: b.id },
    };
    return this.finish(experiment, suite, a, b, options.pairwise === true);
  }

  get(id: string): Promise<Experiment> {
    return this.deps.experiments
      .findById(id)
      .then((e) => e ?? Promise.reject(new NotFoundError('Experimento', id)));
  }

  list(filter?: { suite?: string; limit?: number }): Promise<Experiment[]> {
    return this.deps.experiments.list(filter);
  }

  private variant(v: string | undefined): Pick<ExperimentArm, 'variant'> {
    return v === undefined ? {} : { variant: v };
  }

  private async requireRun(id: string): Promise<EvalRun> {
    const run = await this.deps.runs.findById(id);
    if (!run) throw new NotFoundError('Corrida', id);
    return run;
  }

  private async finish(
    experiment: Experiment,
    suite: SuiteDefinition,
    a: EvalRun,
    b: EvalRun,
    pairwise: boolean,
  ): Promise<Experiment> {
    if (a.status !== 'completed' || b.status !== 'completed') {
      throw new DomainError(`Una corrida falló: ${a.error ?? b.error ?? 'sin detalle'}`, 'run_failed');
    }
    const analysis = analyzeExperiment(a, b);
    const judged = pairwise ? await this.judgePairs(suite, a, b) : undefined;
    const done: Experiment = {
      ...experiment,
      status: 'completed',
      finishedAt: this.deps.clock.now().toISOString(),
      analysis,
      ...(judged && { pairwise: judged }),
    };
    await this.deps.experiments.save(done);
    this.deps.metrics.experimentFinished({ suite: suite.name, verdict: analysis.verdict });
    return done;
  }

  /**
   * Cada par se juzga dos veces, con el orden intercambiado. Si el juez cambia de opinión, es
   * sesgo de posición y el par cuenta como `inconsistent` (no como victoria de nadie).
   */
  private async judgePairs(suite: SuiteDefinition, a: EvalRun, b: EvalRun): Promise<PairwiseSummary> {
    const { pairwiseJudge, telemetry, suites } = this.deps;
    const rubric = suite.scorers.find((s) => s.type === 'llm_judge')?.rubric ?? DEFAULT_RUBRIC;
    const cases = new Map<string, EvalCase>(
      (await suites.loadDataset(suite)).cases.map((c) => [c.id, c] as const),
    );
    const byId = new Map(b.results.map((r) => [r.caseId, r]));
    const pairs = a.results.flatMap((ra) => {
      const rb = byId.get(ra.caseId);
      return rb?.output && ra.output
        ? [{ caseId: ra.caseId, input: ra.input, a: ra.output, b: rb.output }]
        : [];
    });

    let cost = 0;
    const results = await mapWithConcurrency(
      pairs,
      suite.concurrency ?? 4,
      async (p): Promise<PairwiseCase> => {
        const expected = cases.get(p.caseId)?.expected;
        const base = { rubric, input: p.input, ...(expected !== undefined && { expected }) };
        const first = { output: p.a.text, toolCalls: p.a.toolCalls };
        const second = { output: p.b.text, toolCalls: p.b.toolCalls };
        try {
          return await telemetry.rootSpan(
            'eval.pairwise',
            {
              'eval.suite': suite.name,
              'eval.case.id': p.caseId,
              'gen_ai.request.model': pairwiseJudge.model,
            },
            async (span) => {
              const [ab, ba] = await Promise.all([
                pairwiseJudge.compare({ ...base, first, second }),
                pairwiseJudge.compare({ ...base, first: second, second: first }),
              ]);
              cost += ab.costUsd + ba.costUsd;
              const preferred = combineOrders(ab.preferred, ba.preferred);
              span.setAttributes({ 'eval.pairwise.preferred': preferred });
              return { caseId: p.caseId, preferred, reasoning: ab.reasoning };
            },
          );
        } catch (error) {
          // Un error del juez no tumba el experimento: el par queda como empate con la causa.
          return {
            caseId: p.caseId,
            preferred: 'tie',
            reasoning: `error del juez: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      },
    );
    return summarizePairwise(pairwiseJudge.model, results, cost);
  }
}

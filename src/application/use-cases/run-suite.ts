import type { AgentOutput } from '../../domain/agent/agent-output.js';
import { isConversation, mergeTurns, userTurns } from '../../domain/conversation/conversation.js';
import type { EvalCase } from '../../domain/dataset/eval-case.js';
import { filterByTags } from '../../domain/dataset/eval-case.js';
import { DomainError } from '../../domain/shared/errors.js';
import {
  aggregateAttempts,
  isCasePassed,
  summarize,
  type CaseAttempt,
  type CaseResult,
  type EvalRun,
  type RunMode,
} from '../../domain/run/eval-run.js';
import type { Score } from '../../domain/scoring/score.js';
import type { AgentResolver, AgentUnderTest } from '../ports/agent.js';
import type { Judge } from '../ports/judge.js';
import type { EvalMetrics } from '../ports/metrics.js';
import type { RunRepository, SuiteRepository } from '../ports/repositories.js';
import type { Clock, IdGenerator, Logger, SourceInfo } from '../ports/system.js';
import type { Telemetry } from '../ports/telemetry.js';
import { mapWithConcurrency } from '../shared/concurrency.js';
import type { ScorerFactory } from '../scoring/scorer-factory.js';
import type { Scorer } from '../scoring/scorer.js';

export interface RunSuiteOptions {
  /** Sobrescribe la variante del agente declarada en la suite (útil para A/B o demos). */
  readonly variant?: string;
  readonly tags?: readonly string[];
  /** Sobrescribe `trials` de la suite: repeticiones por caso para medir estabilidad. */
  readonly trials?: number;
  /** Uso interno: reemplaza el dataset (p. ej. casos originales + variantes perturbadas). */
  readonly cases?: readonly EvalCase[];
  readonly purpose?: 'standard' | 'robustness';
  readonly onCaseFinished?: (result: CaseResult, done: number, total: number) => void;
}

export interface StartedRun {
  readonly runId: string;
  readonly completion: Promise<EvalRun>;
}

export interface RunSuiteDeps {
  readonly suites: SuiteRepository;
  readonly runs: RunRepository;
  readonly agents: AgentResolver;
  readonly scorers: ScorerFactory;
  readonly judge: Judge;
  readonly telemetry: Telemetry;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly mode: RunMode;
  readonly source: SourceInfo;
  readonly caseTimeoutMs: number;
  readonly metrics: EvalMetrics;
}

const OUTPUT_ATTR_MAX = 4_000;
const MAX_TRIALS = 10;

/**
 * Caso de uso central: ejecuta cada caso del dataset contra el agente, lo puntúa con todos
 * los scorers y persiste la corrida. Cada caso es una traza propia (raíz `eval.case`).
 */
export class RunSuite {
  constructor(private readonly deps: RunSuiteDeps) {}

  async execute(suiteName: string, options: RunSuiteOptions = {}): Promise<EvalRun> {
    const started = await this.start(suiteName, options);
    return started.completion;
  }

  /** Persiste la corrida como `running` y devuelve su id sin esperar a que termine. */
  async start(suiteName: string, options: RunSuiteOptions = {}): Promise<StartedRun> {
    const { suites, runs, agents, scorers, clock, ids, logger, mode, source, judge } = this.deps;
    const suite = await suites.get(suiteName);
    const dataset = options.cases
      ? { name: suite.dataset, cases: options.cases }
      : filterByTags(await suites.loadDataset(suite), options.tags ?? []);
    if (dataset.cases.length === 0) {
      throw new DomainError('No hay casos para ejecutar (revisa las etiquetas)', 'empty_selection');
    }
    const agentSpec =
      options.variant !== undefined && suite.agent.type === 'support-demo'
        ? { ...suite.agent, variant: options.variant }
        : suite.agent;
    const agent = agents.resolve(agentSpec);
    const suiteScorers = scorers.buildAll(suite.scorers);
    const usesJudge = suite.scorers.some((s) => s.type === 'llm_judge');
    const trials = options.trials ?? suite.trials ?? 1;
    if (!Number.isInteger(trials) || trials < 1 || trials > MAX_TRIALS) {
      throw new DomainError(`trials debe ser un entero entre 1 y ${MAX_TRIALS}`, 'invalid_trials');
    }

    const initial: EvalRun = {
      id: ids.next('run'),
      suite: suite.name,
      status: 'running',
      context: {
        mode,
        ...(options.purpose === 'robustness' && { purpose: 'robustness' as const }),
        agent: agent.name,
        ...(agent.model !== undefined && { agentModel: agent.model }),
        ...(usesJudge && { judgeModel: judge.model }),
        ...source,
      },
      startedAt: clock.now().toISOString(),
      results: [],
    };
    await runs.save(initial);
    logger.info('corrida iniciada', {
      runId: initial.id,
      suite: suite.name,
      cases: dataset.cases.length,
      trials,
      mode,
    });

    const completion = (async (): Promise<EvalRun> => {
      try {
        let done = 0;
        const results = await mapWithConcurrency(dataset.cases, suite.concurrency ?? 4, async (c) => {
          // Repeticiones en serie dentro del caso: la concurrencia se reparte entre casos.
          const attempts: CaseAttempt[] = [];
          for (let trial = 1; trial <= trials; trial++) {
            const attempt = await this.runAttempt(initial, agent, suiteScorers, c, trial);
            this.deps.metrics.attemptFinished({
              suite: suite.name,
              mode,
              result: attempt.error !== undefined ? 'error' : attempt.passed ? 'pass' : 'fail',
              latencyMs: attempt.latencyMs,
              costUsd: attempt.output?.costUsd ?? 0,
              toolCalls: attempt.output?.toolCalls.length ?? 0,
              scores: attempt.scores,
            });
            attempts.push(attempt);
          }
          const result = aggregateAttempts({ caseId: c.id, input: c.input, tags: c.tags ?? [] }, attempts);
          options.onCaseFinished?.(result, ++done, dataset.cases.length);
          return result;
        });
        const finished: EvalRun = {
          ...initial,
          status: 'completed',
          finishedAt: clock.now().toISOString(),
          results,
          summary: summarize(results),
        };
        await runs.save(finished);
        this.deps.metrics.runFinished({ suite: suite.name, mode, passRate: finished.summary?.passRate ?? 0 });
        logger.info('corrida completada', { runId: finished.id, passRate: finished.summary?.passRate });
        return finished;
      } catch (error) {
        const failed: EvalRun = {
          ...initial,
          status: 'failed',
          finishedAt: clock.now().toISOString(),
          error: error instanceof Error ? error.message : String(error),
        };
        await runs.save(failed);
        logger.error('corrida fallida', { runId: failed.id, error: failed.error });
        return failed;
      }
    })();

    return { runId: initial.id, completion };
  }

  private runAttempt(
    run: EvalRun,
    agent: AgentUnderTest,
    scorers: readonly Scorer[],
    c: EvalCase,
    trial: number,
  ): Promise<CaseAttempt> {
    const { telemetry, clock, caseTimeoutMs } = this.deps;
    return telemetry.rootSpan(
      'eval.case',
      {
        'eval.run.id': run.id,
        'eval.suite': run.suite,
        'eval.case.id': c.id,
        'eval.trial': trial,
        'eval.mode': run.context.mode,
        'eval.agent': agent.name,
        'eval.input': telemetry.captureContent ? c.input : undefined,
      },
      async (span) => {
        const base = { traceId: span.traceId };
        const t0 = clock.now().getTime();
        try {
          // Un solo plazo para toda la conversación: el caso es la unidad de tiempo.
          const output = await this.converse(agent, c, AbortSignal.timeout(caseTimeoutMs));
          const latencyMs = clock.now().getTime() - t0;
          const scores = await Promise.all(
            scorers.map((s) => this.safeScore(s, { evalCase: c, output, latencyMs })),
          );
          const passed = isCasePassed(scores) && output.refused !== true;
          span.setAttributes({
            'eval.passed': passed,
            'eval.latency_ms': latencyMs,
            'eval.cost_usd': output.costUsd,
            // Trayectoria: nombres en orden (sin argumentos, que pueden tener datos personales).
            'eval.tool_calls': output.toolCalls.length,
            'eval.turns': output.transcript?.length ?? 1,
            'eval.trajectory': output.toolCalls.map((t) => t.name).join(' > '),
            'eval.output': telemetry.captureContent ? output.text.slice(0, OUTPUT_ATTR_MAX) : undefined,
            ...Object.fromEntries(
              scores.filter((s) => s.skipped !== true).map((s) => [`eval.score.${s.scorer}`, s.value]),
            ),
          });
          return { ...base, output, scores, passed, latencyMs };
        } catch (error) {
          span.recordError(error);
          const message = error instanceof Error ? error.message : String(error);
          return {
            ...base,
            output: null,
            scores: [],
            passed: false,
            latencyMs: clock.now().getTime() - t0,
            error: message,
          };
        }
      },
    );
  }

  /**
   * Caso de un turno: una invocación. Conversación: un turno por mensaje del usuario, pasando el
   * historial acumulado (el agente no guarda estado), cada uno con su span `agent.turn`.
   */
  private async converse(agent: AgentUnderTest, c: EvalCase, signal: AbortSignal): Promise<AgentOutput> {
    const { telemetry } = this.deps;
    if (!isConversation(c)) {
      return telemetry.span('agent.invoke', { 'eval.agent': agent.name }, () =>
        agent.invoke(c.input, signal),
      );
    }
    const users = userTurns(c);
    const outputs: AgentOutput[] = [];
    for (const [i, user] of users.entries()) {
      const history = outputs.map((o, j) => ({ user: users[j] ?? '', assistant: o.text }));
      outputs.push(
        await telemetry.span('agent.turn', { 'eval.agent': agent.name, 'eval.turn': i + 1 }, () =>
          agent.invoke(user, signal, history),
        ),
      );
    }
    return mergeTurns(users, outputs);
  }

  /** Un scorer que falla (p. ej. el juez no responde) puntúa 0 con la causa; no tumba la corrida. */
  private async safeScore(scorer: Scorer, ctx: Parameters<Scorer['score']>[0]): Promise<Score> {
    try {
      return await scorer.score(ctx);
    } catch (error) {
      const reason = `error del scorer: ${error instanceof Error ? error.message : String(error)}`;
      this.deps.logger.warn('scorer falló', { scorer: scorer.name, caseId: ctx.evalCase.id, reason });
      return { scorer: scorer.name, value: 0, passed: false, reason };
    }
  }
}

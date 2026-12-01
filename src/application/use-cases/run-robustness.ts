import { filterByTags, type EvalCase } from '../../domain/dataset/eval-case.js';
import {
  analyzeRobustness,
  DEFAULT_ROBUSTNESS,
  perturbCase,
  type PerturbationKind,
  type RobustnessReport,
} from '../../domain/robustness/robustness.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import { hashString } from '../../domain/shared/stats.js';
import type { EvalMetrics } from '../ports/metrics.js';
import type { Perturber } from '../ports/perturber.js';
import type { RunRepository, SuiteRepository } from '../ports/repositories.js';
import type { RunSuite, StartedRun } from './run-suite.js';

export interface RobustnessRequest {
  readonly suite: string;
  /** Por defecto, las de `robustness.perturbations` de la suite (o todas). */
  readonly kinds?: readonly PerturbationKind[];
  readonly tags?: readonly string[];
  readonly variant?: string;
}

export interface StartedRobustness extends StartedRun {
  readonly report: Promise<RobustnessReport>;
}

/**
 * Prueba metamórfica: corre los casos originales y una variante perturbada de cada uno por tipo,
 * en una sola corrida (mismas condiciones), y mide cuántas variantes conservan el veredicto.
 */
export class RunRobustness {
  constructor(
    private readonly suites: SuiteRepository,
    private readonly runs: RunRepository,
    private readonly runSuite: RunSuite,
    private readonly perturber: Perturber,
    private readonly metrics: EvalMetrics,
  ) {}

  async start(request: RobustnessRequest): Promise<StartedRobustness> {
    const suite = await this.suites.get(request.suite);
    const kinds = request.kinds ?? suite.robustness?.perturbations ?? DEFAULT_ROBUSTNESS.perturbations;
    if (kinds.length === 0)
      throw new DomainError('Indica al menos una perturbación', 'invalid_perturbations');
    const originals = filterByTags(await this.suites.loadDataset(suite), request.tags ?? []).cases;
    if (originals.length === 0) throw new DomainError('No hay casos con esas etiquetas', 'empty_selection');

    const variants: EvalCase[] = [];
    for (const c of originals) {
      for (const kind of kinds) {
        // Semilla por caso, tipo y turno: la misma suite siempre genera las mismas variantes.
        variants.push(
          await perturbCase(c, kind, (text, turn) =>
            this.perturber.perturb(text, kind, hashString(`${c.id}|${kind}|${String(turn)}`)),
          ),
        );
      }
    }

    const started = await this.runSuite.start(suite.name, {
      cases: [...originals, ...variants],
      purpose: 'robustness',
      ...(request.variant !== undefined && { variant: request.variant }),
    });
    const report = started.completion.then((run) => {
      if (run.status !== 'completed')
        throw new DomainError(`La corrida falló: ${run.error ?? ''}`, 'run_failed');
      const analysis = analyzeRobustness(run, suite.robustness);
      for (const k of analysis.kinds) {
        if (k.rate !== null)
          this.metrics.robustnessMeasured({ suite: suite.name, kind: k.kind, rate: k.rate });
      }
      return analysis;
    });
    return { ...started, report };
  }

  async execute(request: RobustnessRequest): Promise<RobustnessReport> {
    return (await this.start(request)).report;
  }

  /** Reporte de una corrida de robustez ya terminada. */
  async report(runId: string): Promise<RobustnessReport> {
    const run = await this.runs.findById(runId);
    if (!run) throw new NotFoundError('Corrida', runId);
    if (run.context.purpose !== 'robustness') {
      throw new DomainError('La corrida no es una prueba de robustez', 'not_robustness');
    }
    if (run.status !== 'completed') throw new DomainError('La corrida aún no termina', 'run_not_completed');
    const suite = await this.suites.get(run.suite);
    return analyzeRobustness(run, suite.robustness);
  }
}

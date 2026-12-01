import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import type { EvalRun } from '../../domain/run/eval-run.js';
import type { BaselineStore, RunRepository } from '../ports/repositories.js';
import type { CompareWithBaseline } from './compare-with-baseline.js';

export interface PromoteOptions {
  /**
   * Acepta una corrida que no pasa los gates como nueva referencia (p. ej. un cambio de producto
   * que redefine el comportamiento esperado). Debe ser explícito: es "bajar la vara".
   */
  readonly force?: boolean;
}

/** Fija una corrida completada como referencia de su suite y modo. */
export class PromoteBaseline {
  constructor(
    private readonly runs: RunRepository,
    private readonly baselines: BaselineStore,
    private readonly compare: CompareWithBaseline,
  ) {}

  async execute(runId: string, options: PromoteOptions = {}): Promise<EvalRun> {
    const run = await this.runs.findById(runId);
    if (!run) throw new NotFoundError('Corrida', runId);
    if (run.status !== 'completed') {
      throw new DomainError('Solo una corrida completada puede ser baseline', 'run_not_completed');
    }
    if (run.context.purpose === 'robustness') {
      // Incluye variantes perturbadas: no es comparable con el dataset real. Ni con force.
      throw new DomainError('Una corrida de robustez no puede ser baseline', 'not_promotable');
    }
    if (options.force !== true) {
      const report = await this.compare.forRun(run);
      const failed = report.gates.filter((g) => g.status === 'fail').map((g) => g.gate);
      if (failed.length > 0) {
        throw new DomainError(
          `La corrida no pasa los gates (${failed.join(', ')}); promoverla bajaría la referencia. ` +
            'Usa force si el cambio de comportamiento es intencional.',
          'baseline_regression',
        );
      }
    }
    await this.baselines.save(run);
    return run;
  }
}

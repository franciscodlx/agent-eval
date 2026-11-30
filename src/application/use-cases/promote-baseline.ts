import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import type { EvalRun } from '../../domain/run/eval-run.js';
import type { BaselineStore, RunRepository } from '../ports/repositories.js';

/** Fija una corrida completada como referencia de su suite y modo. */
export class PromoteBaseline {
  constructor(
    private readonly runs: RunRepository,
    private readonly baselines: BaselineStore,
  ) {}

  async execute(runId: string): Promise<EvalRun> {
    const run = await this.runs.findById(runId);
    if (!run) throw new NotFoundError('Corrida', runId);
    if (run.status !== 'completed') {
      throw new DomainError('Solo una corrida completada puede ser baseline', 'run_not_completed');
    }
    await this.baselines.save(run);
    return run;
  }
}

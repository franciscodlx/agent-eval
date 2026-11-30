import { compareRuns, type RegressionReport } from '../../domain/regression/compare.js';
import type { EvalRun } from '../../domain/run/eval-run.js';
import { NotFoundError } from '../../domain/shared/errors.js';
import type { BaselineStore, RunRepository, SuiteRepository } from '../ports/repositories.js';

export class CompareWithBaseline {
  constructor(
    private readonly runs: RunRepository,
    private readonly baselines: BaselineStore,
    private readonly suites: SuiteRepository,
  ) {}

  async byRunId(runId: string): Promise<RegressionReport> {
    const run = await this.runs.findById(runId);
    if (!run) throw new NotFoundError('Corrida', runId);
    return this.forRun(run);
  }

  async forRun(run: EvalRun): Promise<RegressionReport> {
    const suite = await this.suites.get(run.suite);
    const baseline = await this.baselines.get(run.suite, run.context.mode);
    // Una corrida nunca se compara contra sí misma (ocurre justo después de promoverla).
    return compareRuns(run, baseline?.id === run.id ? null : baseline, suite.gates);
  }
}

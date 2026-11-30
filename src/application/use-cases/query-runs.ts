import { NotFoundError } from '../../domain/shared/errors.js';
import type { EvalRun } from '../../domain/run/eval-run.js';
import type { SuiteDefinition } from '../../domain/suite/suite.js';
import type { BaselineStore, RunRepository, SuiteRepository } from '../ports/repositories.js';

export interface SuiteOverview {
  readonly suite: SuiteDefinition;
  readonly caseCount: number;
  readonly baselines: { offline: string | null; live: string | null };
}

/** Lecturas para el dashboard y la CLI (lado "query" de CQRS ligero). */
export class QueryRuns {
  constructor(
    private readonly runs: RunRepository,
    private readonly suites: SuiteRepository,
    private readonly baselines: BaselineStore,
  ) {}

  list(filter?: { suite?: string; limit?: number }): Promise<EvalRun[]> {
    return this.runs.list(filter);
  }

  async get(id: string): Promise<EvalRun> {
    const run = await this.runs.findById(id);
    if (!run) throw new NotFoundError('Corrida', id);
    return run;
  }

  async suitesOverview(): Promise<SuiteOverview[]> {
    const suites = await this.suites.list();
    return Promise.all(
      suites.map(async (suite) => {
        const [dataset, offline, live] = await Promise.all([
          this.suites.loadDataset(suite),
          this.baselines.get(suite.name, 'offline'),
          this.baselines.get(suite.name, 'live'),
        ]);
        return {
          suite,
          caseCount: dataset.cases.length,
          baselines: { offline: offline?.id ?? null, live: live?.id ?? null },
        };
      }),
    );
  }
}

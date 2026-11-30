import { NotFoundError } from '../../domain/shared/errors.js';
import type { EvalRun, RunMode } from '../../domain/run/eval-run.js';
import type { SuiteDefinition } from '../../domain/suite/suite.js';
import type { BaselineStore, RunRepository, SuiteRepository } from '../ports/repositories.js';

export interface SuiteOverview {
  readonly suite: SuiteDefinition;
  readonly caseCount: number;
  readonly baselines: { offline: string | null; live: string | null };
}

/** Un punto de la tendencia de una suite: una corrida completada. */
export interface TrendPoint {
  readonly runId: string;
  readonly startedAt: string;
  readonly gitSha?: string;
  readonly agent: string;
  readonly passRate: number;
  readonly latencyP95Ms: number;
  readonly costUsd: number;
  readonly flaky: number;
  readonly scorers: Readonly<Record<string, number>>;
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

  /** Evolución por corrida (de la más antigua a la más reciente) dentro de un mismo modo. */
  async trends(suite: string, mode: RunMode, limit = 30): Promise<TrendPoint[]> {
    await this.suites.get(suite);
    const runs = await this.runs.list({ suite, limit: limit * 3 });
    return runs
      .filter((r) => r.status === 'completed' && r.summary !== undefined && r.context.mode === mode)
      .slice(0, limit)
      .reverse()
      .flatMap((r) =>
        r.summary
          ? [
              {
                runId: r.id,
                startedAt: r.startedAt,
                ...(r.context.gitSha !== undefined && { gitSha: r.context.gitSha }),
                agent: r.context.agent,
                passRate: r.summary.passRate,
                latencyP95Ms: r.summary.latencyP95Ms,
                costUsd: r.summary.totalCostUsd,
                flaky: r.summary.flaky,
                scorers: Object.fromEntries(r.summary.scorers.map((x) => [x.scorer, x.mean])),
              },
            ]
          : [],
      );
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

import type {
  BaselineStore,
  ExperimentRepository,
  RunRepository,
  SampleRepository,
  SuiteRepository,
} from '../../../application/ports/repositories.js';
import type { CandidateRepository } from '../../../application/ports/coverage.js';
import type { CalibrationExample } from '../../../domain/calibration/calibration.js';
import type { CaseCandidate, CandidateStatus } from '../../../domain/coverage/candidate.js';
import { createDataset, type Dataset, type EvalCase } from '../../../domain/dataset/eval-case.js';
import type { Experiment } from '../../../domain/experiment/experiment.js';
import type { ProductionSample } from '../../../domain/production/production-sample.js';
import type { EvalRun, RunMode } from '../../../domain/run/eval-run.js';
import { NotFoundError } from '../../../domain/shared/errors.js';
import type { SuiteDefinition } from '../../../domain/suite/suite.js';

/** Adaptadores en memoria: tests rápidos y demos sin disco. */

export class InMemoryRunRepository implements RunRepository {
  private readonly runs = new Map<string, EvalRun>();
  save(run: EvalRun): Promise<void> {
    this.runs.set(run.id, run);
    return Promise.resolve();
  }
  findById(id: string): Promise<EvalRun | null> {
    return Promise.resolve(this.runs.get(id) ?? null);
  }
  list(filter: { suite?: string; limit?: number } = {}): Promise<EvalRun[]> {
    return Promise.resolve(
      [...this.runs.values()]
        .filter((r) => filter.suite === undefined || r.suite === filter.suite)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, filter.limit ?? 100),
    );
  }
}

export class InMemoryBaselineStore implements BaselineStore {
  private readonly baselines = new Map<string, EvalRun>();
  get(suite: string, mode: RunMode): Promise<EvalRun | null> {
    return Promise.resolve(this.baselines.get(`${suite}.${mode}`) ?? null);
  }
  save(run: EvalRun): Promise<void> {
    this.baselines.set(`${run.suite}.${run.context.mode}`, run);
    return Promise.resolve();
  }
}

export class InMemorySuiteRepository implements SuiteRepository {
  private readonly cases = new Map<string, EvalCase[]>();
  constructor(
    private readonly suites: readonly SuiteDefinition[],
    datasets: Record<string, readonly EvalCase[]>,
    private readonly calibration: Record<string, CalibrationExample[]> = {},
  ) {
    for (const [name, list] of Object.entries(datasets)) this.cases.set(name, [...list]);
  }
  list(): Promise<SuiteDefinition[]> {
    return Promise.resolve([...this.suites]);
  }
  get(name: string): Promise<SuiteDefinition> {
    const suite = this.suites.find((s) => s.name === name);
    return suite ? Promise.resolve(suite) : Promise.reject(new NotFoundError('Suite', name));
  }
  loadDataset(suite: SuiteDefinition): Promise<Dataset> {
    return Promise.resolve(createDataset(suite.dataset, this.cases.get(suite.dataset) ?? []));
  }
  appendCase(suite: SuiteDefinition, evalCase: EvalCase): Promise<void> {
    this.cases.set(suite.dataset, [...(this.cases.get(suite.dataset) ?? []), evalCase]);
    return Promise.resolve();
  }
  loadCalibration(suite: SuiteDefinition): Promise<CalibrationExample[]> {
    return Promise.resolve([...(this.calibration[suite.calibration?.dataset ?? ''] ?? [])]);
  }
  appendCalibration(suite: SuiteDefinition, examples: readonly CalibrationExample[]): Promise<void> {
    const key = suite.calibration?.dataset ?? '';
    this.calibration[key] = [...(this.calibration[key] ?? []), ...examples];
    return Promise.resolve();
  }
}

export class InMemorySampleRepository implements SampleRepository {
  private readonly samples = new Map<string, ProductionSample>();
  save(sample: ProductionSample): Promise<void> {
    this.samples.set(sample.id, sample);
    return Promise.resolve();
  }
  findById(id: string): Promise<ProductionSample | null> {
    return Promise.resolve(this.samples.get(id) ?? null);
  }
  list(filter: { suite?: string; limit?: number } = {}): Promise<ProductionSample[]> {
    return Promise.resolve(
      [...this.samples.values()]
        .filter((s) => filter.suite === undefined || s.suite === filter.suite)
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
        .slice(0, filter.limit ?? 100),
    );
  }
}

export class InMemoryExperimentRepository implements ExperimentRepository {
  private readonly items = new Map<string, Experiment>();
  save(experiment: Experiment): Promise<void> {
    this.items.set(experiment.id, experiment);
    return Promise.resolve();
  }
  findById(id: string): Promise<Experiment | null> {
    return Promise.resolve(this.items.get(id) ?? null);
  }
  list(filter: { suite?: string; limit?: number } = {}): Promise<Experiment[]> {
    return Promise.resolve(
      [...this.items.values()]
        .filter((e) => filter.suite === undefined || e.suite === filter.suite)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, filter.limit ?? 50),
    );
  }
}

export class InMemoryCandidateRepository implements CandidateRepository {
  private readonly items = new Map<string, CaseCandidate>();
  save(candidate: CaseCandidate): Promise<void> {
    this.items.set(candidate.id, candidate);
    return Promise.resolve();
  }
  findById(id: string): Promise<CaseCandidate | null> {
    return Promise.resolve(this.items.get(id) ?? null);
  }
  list(filter: { suite?: string; status?: CandidateStatus; limit?: number } = {}): Promise<CaseCandidate[]> {
    return Promise.resolve(
      [...this.items.values()]
        .filter((c) => filter.suite === undefined || c.suite === filter.suite)
        .filter((c) => filter.status === undefined || c.status === filter.status)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .slice(0, filter.limit ?? 100),
    );
  }
}

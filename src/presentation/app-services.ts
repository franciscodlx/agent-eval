import type { EvalMetrics } from '../application/ports/metrics.js';
import type { RunMode } from '../domain/run/eval-run.js';
import type { CalibrateJudge } from '../application/use-cases/calibrate-judge.js';
import type { MonitorProduction } from '../application/use-cases/monitor-production.js';
import type { CompareWithBaseline } from '../application/use-cases/compare-with-baseline.js';
import type { ProductionSamples } from '../application/use-cases/production-samples.js';
import type { PromoteBaseline } from '../application/use-cases/promote-baseline.js';
import type { QueryRuns } from '../application/use-cases/query-runs.js';
import type { ReviewProduction } from '../application/use-cases/review-production.js';
import type { AccessControl, AuditTrail } from '../application/use-cases/access-control.js';
import type { DatasetCoverage } from '../application/use-cases/dataset-coverage.js';
import type { Readiness } from '../application/use-cases/readiness.js';
import type { StorageAdmin } from '../application/use-cases/storage-admin.js';
import type { RunRobustness } from '../application/use-cases/run-robustness.js';
import type { RunExperiment } from '../application/use-cases/run-experiment.js';
import type { RunSuite } from '../application/use-cases/run-suite.js';

/** Lo que la capa de entrega (CLI / HTTP) necesita: casos de uso, nunca adaptadores. */
export interface AppServices {
  readonly mode: RunMode;
  readonly runSuite: RunSuite;
  readonly compare: CompareWithBaseline;
  readonly promoteBaseline: PromoteBaseline;
  readonly queries: QueryRuns;
  readonly samples: ProductionSamples;
  readonly calibrateJudge: CalibrateJudge;
  readonly monitor: MonitorProduction;
  readonly review: ReviewProduction;
  readonly experiments: RunExperiment;
  readonly robustness: RunRobustness;
  readonly access: AccessControl;
  readonly audit: AuditTrail;
  readonly storage: StorageAdmin;
  readonly coverage: DatasetCoverage;
  readonly readiness: Readiness;
  /** Métricas para la capa de entrega (HTTP). */
  readonly metrics: EvalMetrics;
  /** URL de la UI de trazas (Jaeger) para un traceId, si está configurada. */
  readonly traceUrl?: (traceId: string) => string;
}

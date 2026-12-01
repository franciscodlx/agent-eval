import { join, resolve } from 'node:path';
import { trace } from '@opentelemetry/api';
import type { Judge, PairwiseJudge } from '../application/ports/judge.js';
import type { Logger } from '../application/ports/system.js';
import { ScorerFactory } from '../application/scoring/scorer-factory.js';
import { CalibrateJudge } from '../application/use-cases/calibrate-judge.js';
import { MonitorProduction } from '../application/use-cases/monitor-production.js';
import { CompareWithBaseline } from '../application/use-cases/compare-with-baseline.js';
import { ProductionSamples } from '../application/use-cases/production-samples.js';
import { PromoteBaseline } from '../application/use-cases/promote-baseline.js';
import { QueryRuns } from '../application/use-cases/query-runs.js';
import { ReviewProduction } from '../application/use-cases/review-production.js';
import { RunExperiment } from '../application/use-cases/run-experiment.js';
import { RunRobustness } from '../application/use-cases/run-robustness.js';
import { AccessControl, AuditTrail } from '../application/use-cases/access-control.js';
import { RunSuite } from '../application/use-cases/run-suite.js';
import { StorageAdmin, type DataStores } from '../application/use-cases/storage-admin.js';
import { DatasetCoverage } from '../application/use-cases/dataset-coverage.js';
import { Readiness, type DependencyCheck } from '../application/use-cases/readiness.js';
import { access, constants, mkdir } from 'node:fs/promises';
import { ClaudeDrafter, RuleBasedDrafter } from '../infrastructure/coverage/drafters.js';
import { FileCandidateRepository } from '../infrastructure/persistence/file/file-candidate-repository.js';
import { DefaultAgentResolver } from '../infrastructure/agents/agent-resolver.js';
import { ClaudeJudge } from '../infrastructure/judges/claude-judge.js';
import { HeuristicJudge } from '../infrastructure/judges/heuristic-judge.js';
import { ClaudePairwiseJudge, HeuristicPairwiseJudge } from '../infrastructure/judges/pairwise-judges.js';
import { ClaudePerturber, RuleBasedPerturber } from '../infrastructure/robustness/perturbers.js';
import { FileApiKeyStore, FileAuditLog, nodeCrypto } from '../infrastructure/security/security.js';
import { createAnthropicClient } from '../infrastructure/llm/anthropic-client.js';
import { FileBaselineStore } from '../infrastructure/persistence/file/file-baseline-store.js';
import { FileExperimentRepository } from '../infrastructure/persistence/file/file-experiment-repository.js';
import { FileRunRepository } from '../infrastructure/persistence/file/file-run-repository.js';
import { FileSampleRepository } from '../infrastructure/persistence/file/file-sample-repository.js';
import { FileSuiteRepository } from '../infrastructure/persistence/file/file-suite-repository.js';
import { openDatabase, type Database } from '../infrastructure/persistence/postgres/database.js';
import {
  PostgresApiKeyStore,
  PostgresAuditLog,
  PostgresCandidateRepository,
  PostgresExperimentRepository,
  PostgresRunRepository,
  PostgresSampleRepository,
} from '../infrastructure/persistence/postgres/repositories.js';
import { detectSource, systemClock, timestampIds } from '../infrastructure/system/system.js';
import { OtelTelemetry } from '../infrastructure/telemetry/otel-telemetry.js';
import { setupMetrics, type Metrics } from '../infrastructure/telemetry/metrics.js';
import { setupTracing, type Tracing } from '../infrastructure/telemetry/tracing.js';
import type { AppServices } from '../presentation/app-services.js';
import type { Config } from './config.js';

const VERSION = '0.1.0';

export interface Container {
  readonly services: AppServices;
  readonly tracing: Tracing;
  readonly metrics: Metrics;
  shutdown(): Promise<void>;
}

/** Almacenamiento operativo en archivos JSON bajo DATA_DIR (modo por defecto, sin dependencias). */
function fileStores(dataDir: string): DataStores {
  return {
    runs: new FileRunRepository(resolve(join(dataDir, 'runs'))),
    samples: new FileSampleRepository(resolve(join(dataDir, 'samples'))),
    experiments: new FileExperimentRepository(resolve(join(dataDir, 'experiments'))),
    candidates: new FileCandidateRepository(resolve(join(dataDir, 'candidates'))),
    keys: new FileApiKeyStore(resolve(join(dataDir, 'api-keys.json'))),
    audit: new FileAuditLog(resolve(join(dataDir, 'audit', 'audit.jsonl')), systemClock, nodeCrypto),
  };
}

function postgresStores(db: Database): DataStores {
  return {
    runs: new PostgresRunRepository(db.pool),
    samples: new PostgresSampleRepository(db.pool),
    experiments: new PostgresExperimentRepository(db.pool),
    candidates: new PostgresCandidateRepository(db.pool),
    keys: new PostgresApiKeyStore(db.pool),
    audit: new PostgresAuditLog(db.pool, systemClock, nodeCrypto),
  };
}

/**
 * Composition root: el único lugar que conoce todas las implementaciones concretas. Es asíncrono
 * porque con PostgreSQL abre el pool y aplica las migraciones antes de aceptar peticiones.
 */
export async function buildContainer(config: Config, logger: Logger): Promise<Container> {
  const db =
    config.STORAGE === 'postgres' && config.DATABASE_URL ? await openDatabase(config.DATABASE_URL) : null;
  const stores = db ? postgresStores(db) : fileStores(config.DATA_DIR);

  const tracing = setupTracing({
    serviceName: config.OTEL_SERVICE_NAME,
    serviceVersion: VERSION,
    ...(config.OTEL_EXPORTER_OTLP_ENDPOINT && { otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT }),
  });
  const metrics = setupMetrics({ serviceName: config.OTEL_SERVICE_NAME, serviceVersion: VERSION });
  const captureContent = config.OTEL_CONTENT_MODE === 'content';
  const telemetry = new OtelTelemetry(trace.getTracer('agent-evals', VERSION), captureContent);

  const client =
    config.mode === 'live'
      ? createAnthropicClient({ tracerProvider: tracing.provider, captureContent })
      : null;
  const judge: Judge = client
    ? new ClaudeJudge(client, config.JUDGE_MODEL, config.JUDGE_EFFORT)
    : new HeuristicJudge();
  const pairwiseJudge: PairwiseJudge = client
    ? new ClaudePairwiseJudge(client, config.JUDGE_MODEL, config.JUDGE_EFFORT)
    : new HeuristicPairwiseJudge();
  const drafter = client
    ? new ClaudeDrafter(client, config.JUDGE_MODEL, config.JUDGE_EFFORT)
    : new RuleBasedDrafter();
  const perturber = client
    ? new ClaudePerturber(client, config.JUDGE_MODEL, config.JUDGE_EFFORT)
    : new RuleBasedPerturber();

  const suites = new FileSuiteRepository(resolve(config.SUITES_DIR));
  const { runs, samples, experiments } = stores;
  const baselines = new FileBaselineStore(resolve(config.BASELINES_DIR));
  const scorers = new ScorerFactory(judge, telemetry);
  const agents = new DefaultAgentResolver({
    mode: config.mode,
    client,
    model: config.AGENT_MODEL,
    effort: config.AGENT_EFFORT,
    telemetry,
  });

  const compare = new CompareWithBaseline(runs, baselines, suites);
  const runSuite = new RunSuite({
    suites,
    runs,
    agents,
    scorers,
    judge,
    telemetry,
    clock: systemClock,
    ids: timestampIds,
    logger,
    mode: config.mode,
    source: detectSource(process.env),
    caseTimeoutMs: config.CASE_TIMEOUT_MS,
    metrics: metrics.recorder,
  });
  // Readiness: almacenamiento operativo y suites legibles (sin ellas no se puede evaluar nada).
  const checks: DependencyCheck[] = [
    db
      ? { name: 'postgres', check: () => db.ping() }
      : {
          name: 'data_dir',
          check: async () => {
            await mkdir(resolve(config.DATA_DIR), { recursive: true });
            await access(resolve(config.DATA_DIR), constants.W_OK);
          },
        },
    {
      name: 'suites',
      check: async () => {
        await suites.list();
      },
    },
  ];
  const traceUi = config.TRACE_UI_URL?.replace(/\/$/, '');
  const services: AppServices = {
    mode: config.mode,
    runSuite,
    compare,
    promoteBaseline: new PromoteBaseline(runs, baselines, compare),
    queries: new QueryRuns(runs, suites, baselines),
    samples: new ProductionSamples(
      suites,
      samples,
      scorers,
      telemetry,
      systemClock,
      timestampIds,
      metrics.recorder,
    ),
    monitor: new MonitorProduction(suites, samples, metrics.recorder),
    review: new ReviewProduction(suites, samples, systemClock, metrics.recorder),
    access: new AccessControl(stores.keys, nodeCrypto, systemClock),
    audit: new AuditTrail(stores.audit, nodeCrypto),
    readiness: new Readiness(checks),
    metrics: metrics.recorder,
    coverage: new DatasetCoverage(
      suites,
      samples,
      runs,
      stores.candidates,
      drafter,
      systemClock,
      timestampIds,
      metrics.recorder,
    ),
    storage: new StorageAdmin(
      db ? 'postgres' : 'file',
      stores,
      // Con PostgreSQL, los archivos de DATA_DIR son el origen de `storage import`.
      db ? fileStores(config.DATA_DIR) : null,
      () => (db ? db.schemaVersion() : Promise.resolve(null)),
      nodeCrypto,
    ),
    robustness: new RunRobustness(suites, runs, runSuite, perturber, metrics.recorder),
    experiments: new RunExperiment({
      suites,
      runs,
      experiments,
      runSuite,
      pairwiseJudge,
      telemetry,
      clock: systemClock,
      ids: timestampIds,
      logger,
      metrics: metrics.recorder,
      mode: config.mode,
    }),
    calibrateJudge: new CalibrateJudge({ suites, scorers, judge, telemetry, mode: config.mode }),
    ...(traceUi && { traceUrl: (traceId: string) => `${traceUi}/trace/${traceId}` }),
  };

  logger.info('contenedor listo', {
    mode: config.mode,
    agentModel: config.mode === 'live' ? config.AGENT_MODEL : 'scripted',
    judge: judge.model,
    otlp: config.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'desactivado',
    storage: db ? 'postgres' : 'file',
  });

  return {
    services,
    tracing,
    metrics,
    shutdown: async () => {
      await Promise.all([tracing.shutdown(), metrics.shutdown(), db?.close()]);
    },
  };
}

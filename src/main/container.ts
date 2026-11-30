import { join, resolve } from 'node:path';
import { trace } from '@opentelemetry/api';
import type { Judge } from '../application/ports/judge.js';
import type { Logger } from '../application/ports/system.js';
import { ScorerFactory } from '../application/scoring/scorer-factory.js';
import { CompareWithBaseline } from '../application/use-cases/compare-with-baseline.js';
import { ProductionSamples } from '../application/use-cases/production-samples.js';
import { PromoteBaseline } from '../application/use-cases/promote-baseline.js';
import { QueryRuns } from '../application/use-cases/query-runs.js';
import { RunSuite } from '../application/use-cases/run-suite.js';
import { DefaultAgentResolver } from '../infrastructure/agents/agent-resolver.js';
import { ClaudeJudge } from '../infrastructure/judges/claude-judge.js';
import { HeuristicJudge } from '../infrastructure/judges/heuristic-judge.js';
import { createAnthropicClient } from '../infrastructure/llm/anthropic-client.js';
import { FileBaselineStore } from '../infrastructure/persistence/file/file-baseline-store.js';
import { FileRunRepository } from '../infrastructure/persistence/file/file-run-repository.js';
import { FileSampleRepository } from '../infrastructure/persistence/file/file-sample-repository.js';
import { FileSuiteRepository } from '../infrastructure/persistence/file/file-suite-repository.js';
import { detectSource, systemClock, timestampIds } from '../infrastructure/system/system.js';
import { OtelTelemetry } from '../infrastructure/telemetry/otel-telemetry.js';
import { setupTracing, type Tracing } from '../infrastructure/telemetry/tracing.js';
import type { AppServices } from '../presentation/app-services.js';
import type { Config } from './config.js';

const VERSION = '0.1.0';

export interface Container {
  readonly services: AppServices;
  readonly tracing: Tracing;
  shutdown(): Promise<void>;
}

/** Composition root: el único lugar que conoce todas las implementaciones concretas. */
export function buildContainer(config: Config, logger: Logger): Container {
  const tracing = setupTracing({
    serviceName: config.OTEL_SERVICE_NAME,
    serviceVersion: VERSION,
    ...(config.OTEL_EXPORTER_OTLP_ENDPOINT && { otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT }),
  });
  const captureContent = config.OTEL_CONTENT_MODE === 'content';
  const telemetry = new OtelTelemetry(trace.getTracer('agent-evals', VERSION), captureContent);

  const client =
    config.mode === 'live'
      ? createAnthropicClient({ tracerProvider: tracing.provider, captureContent })
      : null;
  const judge: Judge = client
    ? new ClaudeJudge(client, config.JUDGE_MODEL, config.JUDGE_EFFORT)
    : new HeuristicJudge();

  const suites = new FileSuiteRepository(resolve(config.SUITES_DIR));
  const runs = new FileRunRepository(resolve(join(config.DATA_DIR, 'runs')));
  const samples = new FileSampleRepository(resolve(join(config.DATA_DIR, 'samples')));
  const baselines = new FileBaselineStore(resolve(config.BASELINES_DIR));
  const scorers = new ScorerFactory(judge, telemetry);
  const agents = new DefaultAgentResolver({
    mode: config.mode,
    client,
    model: config.AGENT_MODEL,
    effort: config.AGENT_EFFORT,
    telemetry,
  });

  const traceUi = config.TRACE_UI_URL?.replace(/\/$/, '');
  const services: AppServices = {
    mode: config.mode,
    runSuite: new RunSuite({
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
    }),
    compare: new CompareWithBaseline(runs, baselines, suites),
    promoteBaseline: new PromoteBaseline(runs, baselines),
    queries: new QueryRuns(runs, suites, baselines),
    samples: new ProductionSamples(suites, samples, scorers, telemetry, systemClock, timestampIds),
    ...(traceUi && { traceUrl: (traceId: string) => `${traceUi}/trace/${traceId}` }),
  };

  logger.info('contenedor listo', {
    mode: config.mode,
    agentModel: config.mode === 'live' ? config.AGENT_MODEL : 'scripted',
    judge: judge.model,
    otlp: config.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'desactivado',
  });

  return { services, tracing, shutdown: () => tracing.shutdown() };
}

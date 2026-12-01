import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Meter } from '@opentelemetry/api';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { AggregationType, MeterProvider, type ViewOptions } from '@opentelemetry/sdk-metrics';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import type { EvalMetrics } from '../../application/ports/metrics.js';
import type { HealthStatus } from '../../domain/production/drift.js';

const SCORE_BUCKETS = [0.1, 0.25, 0.5, 0.6, 0.7, 0.75, 0.8, 0.9, 0.95, 1];
/** Buckets recomendados por las convenciones semánticas de OTel para duración HTTP (segundos). */
const HTTP_BUCKETS_S = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];
const TOOL_CALL_BUCKETS = [0, 1, 2, 3, 4, 5, 6, 8, 10, 15, 20];
const LATENCY_BUCKETS_MS = [100, 250, 500, 1_000, 2_500, 5_000, 10_000, 20_000, 45_000, 90_000];
const HEALTH_VALUE: Record<HealthStatus, number> = { ok: 0, alert: 1, insufficient_data: -1 };

export interface Metrics {
  readonly recorder: EvalMetrics;
  /** Handler HTTP con el formato de exposición de Prometheus (`GET /metrics`). */
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void;
  shutdown(): Promise<void>;
}

/**
 * MeterProvider con lector Prometheus (pull). No abre un puerto propio: el handler se monta en
 * la app HTTP. Para enviar por OTLP basta añadir un PeriodicExportingMetricReader aquí.
 */
export function setupMetrics(config: { serviceName: string; serviceVersion: string }): Metrics {
  const exporter = new PrometheusExporter({ preventServerStart: true });
  const histogram = (name: string, boundaries: number[]): ViewOptions => ({
    instrumentName: name,
    aggregation: { type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM, options: { boundaries } },
  });
  const provider = new MeterProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.serviceName,
      [ATTR_SERVICE_VERSION]: config.serviceVersion,
    }),
    readers: [exporter],
    views: [
      histogram('agent_evals.score', SCORE_BUCKETS),
      histogram('agent_evals.online.score', SCORE_BUCKETS),
      histogram('agent_evals.case.duration', LATENCY_BUCKETS_MS),
      histogram('agent_evals.case.tool_calls', TOOL_CALL_BUCKETS),
      histogram('http.server.request.duration', HTTP_BUCKETS_S),
    ],
  });
  return {
    recorder: new OtelEvalMetrics(provider.getMeter('agent-evals', config.serviceVersion)),
    handler: (req, res) => {
      exporter.getMetricsRequestHandler(req, res);
    },
    shutdown: () => provider.shutdown(),
  };
}

/** Traduce los eventos de la aplicación a instrumentos OTel (contadores, histogramas, gauges). */
export class OtelEvalMetrics implements EvalMetrics {
  private readonly attempts;
  private readonly duration;
  private readonly toolCalls;
  private readonly cost;
  private readonly score;
  private readonly onlineSamples;
  private readonly onlineScore;
  private readonly reviews;
  private readonly httpDuration;
  private readonly experiments;
  private readonly lastPassRate = new Map<string, { suite: string; mode: string; value: number }>();
  private readonly health = new Map<string, number>();
  private readonly coverage = new Map<string, number>();
  private readonly robustness = new Map<string, { suite: string; kind: string; value: number }>();

  constructor(meter: Meter) {
    this.attempts = meter.createCounter('agent_evals.case.attempts', {
      description: 'Ejecuciones de casos de eval por resultado',
    });
    this.duration = meter.createHistogram('agent_evals.case.duration', {
      description: 'Latencia del agente por ejecución de caso',
      unit: 'ms',
    });
    this.toolCalls = meter.createHistogram('agent_evals.case.tool_calls', {
      description: 'Llamadas a herramientas por ejecución (longitud de la trayectoria)',
    });
    this.cost = meter.createCounter('agent_evals.cost', {
      description: 'Costo acumulado del agente bajo prueba',
      unit: 'usd',
    });
    this.score = meter.createHistogram('agent_evals.score', {
      description: 'Score [0,1] por scorer en corridas de eval',
    });
    this.onlineSamples = meter.createCounter('agent_evals.online.samples', {
      description: 'Muestras de producción evaluadas por resultado',
    });
    this.onlineScore = meter.createHistogram('agent_evals.online.score', {
      description: 'Score [0,1] por scorer en tráfico de producción',
    });
    // Nombre y atributos de las convenciones semánticas HTTP de OTel: los dashboards estándar funcionan.
    this.httpDuration = meter.createHistogram('http.server.request.duration', {
      description: 'Duración de las peticiones HTTP atendidas',
      unit: 's',
    });
    this.reviews = meter.createCounter('agent_evals.review.verdicts', {
      description: 'Etiquetas humanas por motivo de revisión y acuerdo con el veredicto automático',
    });
    this.experiments = meter.createCounter('agent_evals.experiments', {
      description: 'Experimentos A/B completados por veredicto',
    });
    meter
      .createObservableGauge('agent_evals.run.pass_rate', {
        description: 'Pass rate de la última corrida completada por suite y modo',
      })
      .addCallback((result) => {
        for (const { suite, mode, value } of this.lastPassRate.values())
          result.observe(value, { suite, mode });
      });
    meter
      .createObservableGauge('agent_evals.coverage.production', {
        description: 'Fracción del tráfico de producción reciente cubierta por el dataset',
      })
      .addCallback((result) => {
        for (const [suite, value] of this.coverage) result.observe(value, { suite });
      });
    meter
      .createObservableGauge('agent_evals.robustness.rate', {
        description: 'Robustez de la última prueba metamórfica por suite y tipo de perturbación',
      })
      .addCallback((result) => {
        for (const { suite, kind, value } of this.robustness.values()) result.observe(value, { suite, kind });
      });
    meter
      .createObservableGauge('agent_evals.production.health', {
        description: 'Estado de drift en producción: 0 ok, 1 alerta, -1 datos insuficientes',
      })
      .addCallback((result) => {
        for (const [suite, value] of this.health) result.observe(value, { suite });
      });
  }

  attemptFinished(e: Parameters<EvalMetrics['attemptFinished']>[0]): void {
    const attrs = { suite: e.suite, mode: e.mode };
    this.attempts.add(1, { ...attrs, result: e.result });
    this.duration.record(e.latencyMs, attrs);
    if (e.result !== 'error') this.toolCalls.record(e.toolCalls, attrs);
    if (e.costUsd > 0) this.cost.add(e.costUsd, attrs);
    for (const s of e.scores) {
      if (s.skipped !== true) this.score.record(s.value, { ...attrs, scorer: s.scorer });
    }
  }

  runFinished(e: Parameters<EvalMetrics['runFinished']>[0]): void {
    this.lastPassRate.set(`${e.suite}.${e.mode}`, { suite: e.suite, mode: e.mode, value: e.passRate });
  }

  onlineSampleEvaluated(e: Parameters<EvalMetrics['onlineSampleEvaluated']>[0]): void {
    this.onlineSamples.add(1, { suite: e.suite, result: e.passed ? 'pass' : 'fail' });
    for (const s of e.scores) {
      if (s.skipped !== true) this.onlineScore.record(s.value, { suite: e.suite, scorer: s.scorer });
    }
  }

  productionHealth(e: Parameters<EvalMetrics['productionHealth']>[0]): void {
    this.health.set(e.suite, HEALTH_VALUE[e.status]);
  }

  sampleReviewed(e: Parameters<EvalMetrics['sampleReviewed']>[0]): void {
    this.reviews.add(1, {
      suite: e.suite,
      reason: e.reason,
      agreement: e.agrees ? 'agree' : 'disagree',
    });
  }

  experimentFinished(e: Parameters<EvalMetrics['experimentFinished']>[0]): void {
    this.experiments.add(1, { suite: e.suite, verdict: e.verdict });
  }

  robustnessMeasured(e: Parameters<EvalMetrics['robustnessMeasured']>[0]): void {
    this.robustness.set(`${e.suite}.${e.kind}`, { suite: e.suite, kind: e.kind, value: e.rate });
  }

  coverageMeasured(e: Parameters<EvalMetrics['coverageMeasured']>[0]): void {
    this.coverage.set(e.suite, e.rate);
  }

  httpRequest(e: Parameters<EvalMetrics['httpRequest']>[0]): void {
    this.httpDuration.record(e.durationMs / 1000, {
      'http.request.method': e.method,
      'http.route': e.route,
      'http.response.status_code': e.status,
    });
  }
}

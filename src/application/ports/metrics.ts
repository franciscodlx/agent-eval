import type { ExperimentVerdict } from '../../domain/experiment/experiment.js';
import type { HealthStatus } from '../../domain/production/drift.js';
import type { PerturbationKind } from '../../domain/robustness/robustness.js';
import type { ReviewReason } from '../../domain/review/review.js';
import type { RunMode } from '../../domain/run/eval-run.js';
import type { Score } from '../../domain/scoring/score.js';

/**
 * Métricas agregadas (complementan las trazas): series temporales baratas para dashboards y
 * alertas en Prometheus/Grafana. Las trazas responden "por qué falló este caso"; las métricas,
 * "desde cuándo y cuánto empeoró".
 */
export interface EvalMetrics {
  attemptFinished(e: {
    readonly suite: string;
    readonly mode: RunMode;
    readonly result: 'pass' | 'fail' | 'error';
    readonly latencyMs: number;
    readonly costUsd: number;
    /** Llamadas a herramientas de la ejecución (longitud de la trayectoria). */
    readonly toolCalls: number;
    readonly scores: readonly Score[];
  }): void;
  runFinished(e: { readonly suite: string; readonly mode: RunMode; readonly passRate: number }): void;
  onlineSampleEvaluated(e: {
    readonly suite: string;
    readonly passed: boolean;
    readonly scores: readonly Score[];
  }): void;
  productionHealth(e: { readonly suite: string; readonly status: HealthStatus }): void;
  /** Una persona etiquetó una muestra; `agrees` = coincide con el veredicto automático. */
  sampleReviewed(e: {
    readonly suite: string;
    readonly reason: ReviewReason;
    readonly agrees: boolean;
  }): void;
  experimentFinished(e: { readonly suite: string; readonly verdict: ExperimentVerdict }): void;
  /** Petición HTTP atendida (ruta como plantilla, nunca con ids). */
  httpRequest(e: {
    readonly method: string;
    readonly route: string;
    readonly status: number;
    readonly durationMs: number;
  }): void;
  /** Fracción del tráfico reciente cubierto por el dataset. */
  coverageMeasured(e: { readonly suite: string; readonly rate: number }): void;
  robustnessMeasured(e: {
    readonly suite: string;
    readonly kind: PerturbationKind;
    readonly rate: number;
  }): void;
}

export const noopMetrics: EvalMetrics = {
  attemptFinished: () => undefined,
  runFinished: () => undefined,
  onlineSampleEvaluated: () => undefined,
  productionHealth: () => undefined,
  sampleReviewed: () => undefined,
  experimentFinished: () => undefined,
  robustnessMeasured: () => undefined,
  coverageMeasured: () => undefined,
  httpRequest: () => undefined,
};

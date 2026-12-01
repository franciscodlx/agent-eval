import type { CalibrationExample } from '../../domain/calibration/calibration.js';
import type { ProductionSample } from '../../domain/production/production-sample.js';
import {
  buildReviewQueue,
  reviewReasonFor,
  reviewStats,
  type HumanReview,
  type QueueItem,
  type ReviewReason,
  type ReviewStats,
  type ReviewVerdict,
} from '../../domain/review/review.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import { judgeThresholds, type SuiteDefinition } from '../../domain/suite/suite.js';
import type { EvalMetrics } from '../ports/metrics.js';
import type { SampleRepository, SuiteRepository } from '../ports/repositories.js';
import type { Clock } from '../ports/system.js';

/** Tope de muestras que se leen para armar la cola y las estadísticas. */
const SCAN_LIMIT = 5_000;

export interface ReviewInput {
  readonly sampleId: string;
  readonly verdict: ReviewVerdict;
  readonly reviewer: string;
  readonly note?: string;
}

export interface CalibrationExport {
  readonly suite: string;
  readonly added: number;
  /** Ya estaban en el set de calibración (la exportación es idempotente). */
  readonly alreadyExported: number;
  readonly ids: readonly string[];
}

/** Prefijo de los ejemplos de calibración que vienen de una revisión de producción. */
export const REVIEW_EXAMPLE_PREFIX = 'rev-';

/**
 * Human-in-the-loop sobre el tráfico de producción: cola priorizada, etiquetado, estimación
 * de fugas del evaluador automático y exportación de etiquetas al set de calibración del juez.
 */
export class ReviewProduction {
  constructor(
    private readonly suites: SuiteRepository,
    private readonly samples: SampleRepository,
    private readonly clock: Clock,
    private readonly metrics: EvalMetrics,
  ) {}

  /** @param reason solo un tipo de pendiente (p. ej. `audit` para trabajar la auditoría). */
  async queue(suiteName: string, limit = 20, reason?: ReviewReason): Promise<QueueItem[]> {
    const { suite, samples } = await this.load(suiteName);
    return buildReviewQueue(samples, judgeThresholds(suite), suite.review)
      .filter((q) => reason === undefined || q.reason === reason)
      .slice(0, limit);
  }

  async stats(suiteName: string): Promise<ReviewStats> {
    const { suite, samples } = await this.load(suiteName);
    return reviewStats(suite.name, samples, judgeThresholds(suite), suite.review);
  }

  async review(input: ReviewInput): Promise<ProductionSample> {
    const reviewer = input.reviewer.trim();
    if (reviewer === '') throw new DomainError('Falta quién revisa (reviewer)', 'invalid_review');
    const sample = await this.samples.findById(input.sampleId);
    if (!sample) throw new NotFoundError('Muestra', input.sampleId);
    const suite = await this.suites.get(sample.suite);

    // Una corrección conserva el motivo original: si no, re-etiquetar una auditoría la sacaría
    // de la estimación de fugas.
    const reason =
      sample.review?.reason ?? reviewReasonFor(sample, judgeThresholds(suite), suite.review) ?? 'manual';
    const note = input.note?.trim();
    const review: HumanReview = {
      verdict: input.verdict,
      reviewer,
      ...(note && { note }),
      reviewedAt: this.clock.now().toISOString(),
      reason,
    };
    const updated: ProductionSample = { ...sample, review };
    await this.samples.save(updated);
    this.metrics.sampleReviewed({
      suite: suite.name,
      reason,
      agrees: (input.verdict === 'pass') === sample.passed,
    });
    return updated;
  }

  /**
   * Agrega las muestras revisadas al set de calibración del juez: cada desacuerdo humano-juez
   * en producción es justo el ejemplo que la calibración necesita. Idempotente por id.
   */
  async exportToCalibration(suiteName: string): Promise<CalibrationExport> {
    const { suite, samples } = await this.load(suiteName);
    const existing = new Set((await this.suites.loadCalibration(suite)).map((e) => e.id));
    const reviewed = samples.filter(
      (s): s is ProductionSample & { review: HumanReview } => s.review !== undefined,
    );
    const fresh = reviewed.filter((s) => !existing.has(REVIEW_EXAMPLE_PREFIX + s.id));
    const examples: CalibrationExample[] = fresh.map((s) => ({
      id: REVIEW_EXAMPLE_PREFIX + s.id,
      input: s.input,
      output: s.output,
      ...(s.toolCalls.length > 0 && { toolCalls: s.toolCalls }),
      humanPass: s.review.verdict === 'pass',
      note: `[${s.review.reviewer} · ${s.review.reason}] ${s.review.note ?? ''}`.trim(),
    }));
    await this.suites.appendCalibration(suite, examples);
    return {
      suite: suite.name,
      added: examples.length,
      alreadyExported: reviewed.length - fresh.length,
      ids: examples.map((e) => e.id),
    };
  }

  private async load(name: string): Promise<{ suite: SuiteDefinition; samples: ProductionSample[] }> {
    const suite = await this.suites.get(name);
    return { suite, samples: await this.samples.list({ suite: suite.name, limit: SCAN_LIMIT }) };
  }
}

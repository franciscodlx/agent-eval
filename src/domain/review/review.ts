import { computeAgreement, type AgreementMetrics, type LabeledVerdict } from '../calibration/calibration.js';
import type { ProductionSample } from '../production/production-sample.js';
import { verdictOf, type GateResult } from '../shared/gate.js';
import { round } from '../shared/stats.js';

/**
 * Revisión humana del tráfico de producción. Ningún evaluador automático es la verdad: una
 * persona revisa una muestra priorizada y sus etiquetas (1) miden cuánto se equivoca la
 * evaluación online, (2) alimentan el set de calibración del juez y (3) se convierten en casos.
 */

export type ReviewVerdict = 'pass' | 'fail';

/**
 * Por qué una muestra entró a la cola. Importa para la estadística: solo la auditoría aleatoria
 * es una muestra representativa de lo que el evaluador automático aprueba.
 */
export type ReviewReason = 'auto_fail' | 'borderline' | 'audit' | 'manual';

export interface HumanReview {
  readonly verdict: ReviewVerdict;
  readonly reviewer: string;
  readonly note?: string;
  readonly reviewedAt: string;
  readonly reason: ReviewReason;
}

/** Configuración de la sección `review:` de la suite. */
export interface ReviewSpec {
  /** Fracción de muestras aprobadas que se auditan al azar (estimación sin sesgo de fugas). */
  readonly auditRate?: number;
  /** Distancia al umbral del juez que se considera dudosa (|score − umbral| < margen). */
  readonly borderlineMargin?: number;
  /** Máximo de respuestas malas que el evaluador automático deja pasar (medido en la auditoría). */
  readonly maxEscapeRate?: number;
  /** Auditorías revisadas necesarias antes de aplicar `maxEscapeRate`. */
  readonly minAuditSamples?: number;
}

export const DEFAULT_REVIEW = {
  auditRate: 0.1,
  borderlineMargin: 0.05,
  maxEscapeRate: 0.05,
  minAuditSamples: 10,
} as const satisfies Required<ReviewSpec>;

/** Prioridad de cada motivo: menor = se revisa antes. */
const PRIORITY: Record<ReviewReason, number> = { auto_fail: 1, borderline: 2, audit: 3, manual: 4 };

/**
 * Hash del id → [0,1). La selección de auditoría es determinista: la misma muestra siempre está
 * (o no) en la auditoría, así nadie puede "elegir" qué auditar. FNV-1a + finalizador fmix32
 * (MurmurHash3): sin la mezcla final, ids secuenciales (`smp_0001`, `smp_0002`…) caen todos
 * en la misma franja y la auditoría deja de ser aleatoria.
 */
export function auditBucket(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return (hash >>> 0) / 4_294_967_296;
}

/**
 * Motivo de revisión de una muestra, o null si no hace falta revisarla.
 * @param judgeThresholds umbral de aprobación de cada scorer `llm_judge` de la suite.
 */
export function reviewReasonFor(
  sample: ProductionSample,
  judgeThresholds: ReadonlyMap<string, number>,
  spec: ReviewSpec = {},
): ReviewReason | null {
  const cfg = { ...DEFAULT_REVIEW, ...spec };
  if (!sample.passed) return 'auto_fail';
  const borderline = sample.scores.some((s) => {
    const threshold = judgeThresholds.get(s.scorer);
    return (
      threshold !== undefined && s.skipped !== true && Math.abs(s.value - threshold) < cfg.borderlineMargin
    );
  });
  if (borderline) return 'borderline';
  return auditBucket(sample.id) < cfg.auditRate ? 'audit' : null;
}

export interface QueueItem {
  readonly sample: ProductionSample;
  readonly reason: ReviewReason;
}

/** Muestras sin revisar que necesitan una persona, por prioridad y de la más reciente a la más antigua. */
export function buildReviewQueue(
  samples: readonly ProductionSample[],
  judgeThresholds: ReadonlyMap<string, number>,
  spec: ReviewSpec = {},
): QueueItem[] {
  return samples
    .filter((s) => s.review === undefined)
    .flatMap((sample) => {
      const reason = reviewReasonFor(sample, judgeThresholds, spec);
      return reason ? [{ sample, reason }] : [];
    })
    .sort(
      (a, b) =>
        PRIORITY[a.reason] - PRIORITY[b.reason] || b.sample.receivedAt.localeCompare(a.sample.receivedAt),
    );
}

/** Intervalo de Wilson al 95%: honesto con muestras pequeñas (no da [0,0] con 0 de 10). */
export function wilsonInterval(successes: number, n: number, z = 1.96): { low: number; high: number } | null {
  if (n === 0) return null;
  const p = successes / n;
  const z2 = z * z;
  const center = (p + z2 / (2 * n)) / (1 + z2 / n);
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return { low: round(Math.max(0, center - margin)), high: round(Math.min(1, center + margin)) };
}

export interface EscapeEstimate {
  /** Muestras de auditoría revisadas (aprobadas automáticamente, elegidas al azar). */
  readonly n: number;
  /** De ellas, cuántas reprobó la persona: respuestas malas que se "escaparon". */
  readonly escaped: number;
  readonly rate: number | null;
  readonly interval: { low: number; high: number } | null;
}

export interface ReviewStats {
  readonly suite: string;
  readonly reviewed: number;
  readonly pending: number;
  readonly pendingByReason: Readonly<Record<ReviewReason, number>>;
  readonly reviewedByReason: Readonly<Record<ReviewReason, number>>;
  /**
   * Acuerdo entre la persona y el veredicto automático sobre todo lo revisado. Ojo: la cola
   * sobre-representa fallos, así que es un acuerdo "en los casos difíciles", no global.
   */
  readonly agreement: AgreementMetrics;
  readonly escape: EscapeEstimate;
  readonly gates: readonly GateResult[];
  readonly verdict: 'pass' | 'fail';
}

const byReason = (reasons: readonly ReviewReason[]): Record<ReviewReason, number> => {
  const counts: Record<ReviewReason, number> = { auto_fail: 0, borderline: 0, audit: 0, manual: 0 };
  for (const r of reasons) counts[r]++;
  return counts;
};

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

export function reviewStats(
  suite: string,
  samples: readonly ProductionSample[],
  judgeThresholds: ReadonlyMap<string, number>,
  spec: ReviewSpec = {},
): ReviewStats {
  const cfg = { ...DEFAULT_REVIEW, ...spec };
  const reviewed = samples.filter(
    (s): s is ProductionSample & { review: HumanReview } => s.review !== undefined,
  );
  const queue = buildReviewQueue(samples, judgeThresholds, spec);

  const verdicts: LabeledVerdict[] = reviewed.map((s) => ({
    exampleId: s.id,
    humanPass: s.review.verdict === 'pass',
    judgePass: s.passed,
    judgeScore: s.passed ? 1 : 0,
    reason: s.review.note ?? '',
  }));

  const audited = reviewed.filter((s) => s.review.reason === 'audit');
  const escaped = audited.filter((s) => s.review.verdict === 'fail').length;
  const escape: EscapeEstimate = {
    n: audited.length,
    escaped,
    rate: audited.length === 0 ? null : round(escaped / audited.length),
    interval: wilsonInterval(escaped, audited.length),
  };

  const gate: GateResult =
    escape.rate === null || escape.n < cfg.minAuditSamples
      ? {
          gate: 'max_escape_rate',
          status: 'skipped',
          actual: escape.rate,
          limit: cfg.maxEscapeRate,
          message: `${escape.n}/${cfg.minAuditSamples} auditorías revisadas`,
        }
      : {
          gate: 'max_escape_rate',
          status: escape.rate <= cfg.maxEscapeRate ? 'pass' : 'fail',
          actual: escape.rate,
          limit: cfg.maxEscapeRate,
          message: `${escape.escaped}/${escape.n} = ${pct(escape.rate)} (máx ${pct(cfg.maxEscapeRate)})`,
        };

  return {
    suite,
    reviewed: reviewed.length,
    pending: queue.length,
    pendingByReason: byReason(queue.map((q) => q.reason)),
    reviewedByReason: byReason(reviewed.map((s) => s.review.reason)),
    agreement: computeAgreement(verdicts),
    escape,
    gates: [gate],
    verdict: verdictOf([gate]),
  };
}

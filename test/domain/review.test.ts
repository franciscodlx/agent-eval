import { describe, expect, it } from 'vitest';
import type { ProductionSample } from '../../src/domain/production/production-sample.js';
import {
  auditBucket,
  buildReviewQueue,
  reviewReasonFor,
  reviewStats,
  wilsonInterval,
  type HumanReview,
} from '../../src/domain/review/review.js';
import { judgeThresholds } from '../../src/domain/suite/suite.js';
import { demoSuite } from '../support/fixtures.js';

const thresholds = judgeThresholds(demoSuite); // quality → 0.75 (default)

const sample = (
  id: string,
  quality: number,
  extra: Partial<ProductionSample> = {},
  at = '2026-11-30T10:00:00.000Z',
): ProductionSample => ({
  id,
  suite: 'demo',
  input: `in ${id}`,
  output: `out ${id}`,
  toolCalls: [],
  metadata: {},
  receivedAt: at,
  scores: [
    { scorer: 'quality', value: quality, passed: quality >= 0.75, reason: '' },
    { scorer: 'latency', value: 0.76, passed: true, reason: '' },
  ],
  passed: quality >= 0.75,
  ...extra,
});

const review = (verdict: 'pass' | 'fail', reason: HumanReview['reason']): HumanReview => ({
  verdict,
  reason,
  reviewer: 'ana',
  reviewedAt: '2026-11-30T11:00:00.000Z',
});

/** Busca ids que caen dentro / fuera de la auditoría con la tasa dada (la selección es un hash). */
const idsBy = (inAudit: boolean, rate: number, n: number): string[] => {
  const ids: string[] = [];
  for (let i = 0; ids.length < n; i++) {
    if (auditBucket(`smp_${i}`) < rate === inAudit) ids.push(`smp_${i}`);
  }
  return ids;
};

describe('cola de revisión humana', () => {
  it('motivo: reprobada > dudosa (solo scorers de juez) > auditoría determinista > nada', () => {
    const [audited = ''] = idsBy(true, 0.3, 1);
    const [notAudited = ''] = idsBy(false, 0.3, 1);
    const spec = { auditRate: 0.3, borderlineMargin: 0.05 };
    expect(reviewReasonFor(sample('a', 0.2), thresholds, spec)).toBe('auto_fail');
    expect(reviewReasonFor(sample('b', 0.78), thresholds, spec)).toBe('borderline');
    // `latency` vale 0.76 pero no es un juez: no cuenta como dudosa.
    expect(reviewReasonFor(sample(audited, 1), thresholds, spec)).toBe('audit');
    expect(reviewReasonFor(sample(notAudited, 1), thresholds, spec)).toBeNull();
    // Determinista: la misma muestra siempre cae igual.
    expect(auditBucket(audited)).toBe(auditBucket(audited));
    expect(reviewReasonFor(sample(audited, 1), thresholds, { auditRate: 0 })).toBeNull();
  });

  it('ordena por prioridad y recencia, y excluye lo ya revisado', () => {
    const queue = buildReviewQueue(
      [
        sample('dudosa', 0.77),
        sample('vieja', 0.1, {}, '2026-11-30T09:00:00.000Z'),
        sample('nueva', 0.1, {}, '2026-11-30T12:00:00.000Z'),
        sample('hecha', 0.1, { review: review('fail', 'auto_fail') }),
      ],
      thresholds,
      { auditRate: 0 },
    );
    expect(queue.map((q) => [q.sample.id, q.reason])).toEqual([
      ['nueva', 'auto_fail'],
      ['vieja', 'auto_fail'],
      ['dudosa', 'borderline'],
    ]);
  });

  it('la selección de auditoría es uniforme incluso con ids secuenciales', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `smp_20261130T120000_${String(i).padStart(4, '0')}`);
    const rate = ids.filter((id) => auditBucket(id) < 0.1).length / ids.length;
    expect(rate).toBeGreaterThan(0.08);
    expect(rate).toBeLessThan(0.12);
  });
});

describe('estadísticas de revisión', () => {
  it('intervalo de Wilson: no colapsa a [0,0] con 0 eventos', () => {
    expect(wilsonInterval(0, 0)).toBeNull();
    const ci = wilsonInterval(0, 10);
    expect(ci?.low).toBe(0);
    expect(ci?.high).toBeCloseTo(0.2775, 3);
  });

  it('acuerdo sobre todo lo revisado; fugas solo desde la auditoría aleatoria', () => {
    const samples = [
      sample('f1', 0.1, { review: review('fail', 'auto_fail') }), // acuerdo
      sample('f2', 0.1, { review: review('pass', 'auto_fail') }), // juez demasiado estricto
      sample('a1', 1, { review: review('pass', 'audit') }),
      sample('a2', 1, { review: review('fail', 'audit') }), // fuga
      sample('m1', 1, { review: review('fail', 'manual') }), // fuga, pero no aleatoria: no cuenta
      sample('p1', 0.2),
    ];
    const stats = reviewStats('demo', samples, thresholds, {
      auditRate: 0,
      maxEscapeRate: 0.2,
      minAuditSamples: 2,
    });
    expect(stats).toMatchObject({ reviewed: 5, pending: 1, pendingByReason: { auto_fail: 1 } });
    expect(stats.reviewedByReason).toEqual({ auto_fail: 2, borderline: 0, audit: 2, manual: 1 });
    expect(stats.agreement).toMatchObject({ n: 5, truePass: 1, trueFail: 1, falsePass: 2, falseFail: 1 });
    expect(stats.escape).toMatchObject({ n: 2, escaped: 1, rate: 0.5 });
    expect(stats.gates[0]).toMatchObject({ gate: 'max_escape_rate', status: 'fail' });
    expect(stats.verdict).toBe('fail');
  });

  it('sin auditorías suficientes el gate queda skipped (nunca pass por omisión)', () => {
    const stats = reviewStats('demo', [sample('a1', 1, { review: review('pass', 'audit') })], thresholds, {
      minAuditSamples: 5,
    });
    expect(stats.gates[0]).toMatchObject({ status: 'skipped', message: '1/5 auditorías revisadas' });
    expect(stats.verdict).toBe('pass');
  });
});

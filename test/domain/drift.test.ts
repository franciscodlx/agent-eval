import { describe, expect, it } from 'vitest';
import { assessDrift, rollingPassRate, windowStats } from '../../src/domain/production/drift.js';
import type { ProductionSample } from '../../src/domain/production/production-sample.js';

let seq = 0;
const sample = (passed: boolean, quality = passed ? 1 : 0.5): ProductionSample => {
  seq++;
  return {
    id: `smp_${seq}`,
    suite: 's',
    input: 'x',
    output: 'y',
    toolCalls: [],
    metadata: {},
    receivedAt: new Date(Date.UTC(2026, 10, 30, 0, 0, seq)).toISOString(),
    scores: [
      { scorer: 'quality', value: quality, passed },
      { scorer: 'contains', value: 0, passed: true, reason: '', skipped: true },
    ].map((s) => ({ reason: '', ...s })),
    passed,
  };
};
const many = (n: number, passed: (i: number) => boolean) =>
  Array.from({ length: n }, (_, i) => sample(passed(i)));
const spec = { window: 10, minSamples: 5, minPassRate: 0.8, maxPassRateDrop: 0.2, maxScoreDrop: 0.2 };

describe('drift en producción', () => {
  it('estadísticas de ventana ignoran scores skipped', () => {
    const stats = windowStats(many(4, (i) => i !== 0));
    expect(stats).toMatchObject({ n: 4, passRate: 0.75, scorers: [{ scorer: 'quality', n: 4 }] });
  });

  it('sin muestras suficientes el estado es insufficient_data, nunca ok', () => {
    const health = assessDrift(
      's',
      many(3, () => true),
      spec,
    );
    expect(health.status).toBe('insufficient_data');
    expect(health.checks.every((c) => c.status === 'skipped')).toBe(true);
  });

  it('ok cuando la ventana actual se mantiene', () => {
    const health = assessDrift(
      's',
      many(20, (i) => i % 10 !== 0),
      spec,
    );
    expect(health.status).toBe('ok');
    expect(health.previous?.n).toBe(10);
  });

  it('alerta por caída frente a la ventana anterior y por umbral absoluto', () => {
    // 10 sanas (100%) seguidas de 10 con 50% de aprobación.
    const samples = [...many(10, () => true), ...many(10, (i) => i % 2 === 0)];
    const health = assessDrift('s', [...samples].reverse(), spec);
    expect(health.status).toBe('alert');
    const failed = health.checks.filter((c) => c.status === 'fail').map((c) => c.gate);
    expect(failed).toEqual(['min_pass_rate', 'pass_rate_drop', 'score_drop:quality']);
    expect(health.current.passRate).toBe(0.5);
    expect(health.series).toHaveLength(20);
    expect(health.series.at(-1)?.passRate).toBe(0.5);
  });

  it('pass rate móvil sobre las últimas N muestras', () => {
    const series = rollingPassRate([sample(true), sample(false), sample(false), sample(true)], 2);
    expect(series.map((p) => p.passRate)).toEqual([1, 0.5, 0, 0.5]);
  });
});

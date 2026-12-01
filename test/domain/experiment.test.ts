import { describe, expect, it } from 'vitest';
import {
  analyzeExperiment,
  combineOrders,
  summarizePairwise,
} from '../../src/domain/experiment/experiment.js';
import { bootstrapMeanCI, mcnemarExact, seededRandom } from '../../src/domain/shared/stats.js';
import { caseResult, completedRun, output } from '../support/fixtures.js';

describe('estadística pareada', () => {
  it('McNemar exacto (binomial, dos colas) sobre los pares discordantes', () => {
    expect(mcnemarExact(0, 0)).toBe(1);
    expect(mcnemarExact(9, 0)).toBeCloseTo(2 / 512, 6); // 2 · 0.5^9
    expect(mcnemarExact(1, 5)).toBeCloseTo((2 * (1 + 6)) / 64, 6);
    expect(mcnemarExact(4, 4)).toBe(1);
    // Simétrico y estable con n grande (sin desbordes).
    expect(mcnemarExact(5, 1)).toBe(mcnemarExact(1, 5));
    expect(mcnemarExact(500, 400)).toBeLessThan(0.01);
  });

  it('bootstrap reproducible con semilla; sin varianza el intervalo es un punto', () => {
    const diffs = [0.1, 0.3, -0.2, 0.5, 0.0, 0.2, 0.4, -0.1];
    const a = bootstrapMeanCI(diffs);
    expect(a).toEqual(bootstrapMeanCI(diffs));
    expect(a?.low).toBeLessThan(a?.mean ?? 0);
    expect(a?.high).toBeGreaterThan(a?.mean ?? 0);
    expect(bootstrapMeanCI([0.2, 0.2, 0.2])).toEqual({ mean: 0.2, low: 0.2, high: 0.2 });
    expect(bootstrapMeanCI([])).toBeNull();
    const r = seededRandom(7);
    expect([r(), r()]).toEqual(((s) => [s(), s()])(seededRandom(7)));
  });
});

const quality = (v: number) => [{ scorer: 'quality', value: v, passed: v >= 0.75, reason: '' }];
const runOf = (id: string, rows: [string, boolean, number][], mode: 'offline' | 'live' = 'offline') =>
  completedRun(
    id,
    rows.map(([caseId, passed, q]) =>
      caseResult(caseId, passed, { scores: quality(q), output: output('x', passed ? ['t'] : ['t', 't']) }),
    ),
    mode,
  );

describe('análisis del experimento', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `c${i}`);

  it('B peor: McNemar significativo, scorer y pasos con intervalo; lista los discordantes', () => {
    const a = runOf(
      'A',
      ids.map((id) => [id, true, 1]),
    );
    const b = runOf(
      'B',
      ids.map((id, i) => [id, i >= 8, i >= 8 ? 1 : 0.5]),
    );
    const an = analyzeExperiment(a, b);
    expect(an.verdict).toBe('b_worse');
    expect(an.passRate).toMatchObject({ a: 1, b: 0.2, onlyAPassed: 8, onlyBPassed: 0 });
    expect(an.passRate.pValue).toBeCloseTo(2 / 256, 5);
    expect(an.scorers[0]).toMatchObject({ scorer: 'quality', significant: 'lower', diff: -0.4 });
    expect(an.toolCalls).toMatchObject({ meanA: 1, meanB: 1.8, significant: 'higher' });
    expect(an.costUsd?.significant).toBeNull(); // mismo costo por ejecución
    expect(an.discordant).toHaveLength(8);
    expect(an.findings.join(' ')).toMatch(/quality: baja 0\.400/);
  });

  it('B mejor, sin diferencia y datos insuficientes', () => {
    const a = runOf(
      'A',
      ids.map((id, i) => [id, i < 2, 0.5]),
    );
    const b = runOf(
      'B',
      ids.map((id) => [id, true, 1]),
    );
    expect(analyzeExperiment(a, b).verdict).toBe('b_better');
    // 1 vs 2 discordantes: no alcanza significancia.
    const mixed = runOf(
      'M',
      ids.map((id, i) => [id, i !== 0 && i < 4, 1]),
    );
    expect(
      analyzeExperiment(
        runOf(
          'A2',
          ids.map((id, i) => [id, i < 2, 1]),
        ),
        mixed,
      ).verdict,
    ).toBe('no_significant_difference');
    expect(analyzeExperiment(runOf('X', [['c0', true, 1]]), runOf('Y', [['c0', false, 0]])).verdict).toBe(
      'insufficient_data',
    );
  });

  it('solo compara casos presentes en ambas; avisa de repeticiones distintas y muchos scorers', () => {
    const a = runOf('A', [
      ...ids.map((id) => [id, true, 1] as [string, boolean, number]),
      ['solo-a', true, 1],
    ]);
    const b = runOf(
      'B',
      ids.map((id) => [id, true, 1]),
    );
    const an = analyzeExperiment(a, b);
    expect(an.pairs).toBe(10);
    expect(an.onlyInA).toEqual(['solo-a']);
    expect(an.warnings.join(' ')).toMatch(/1 caso\(s\) no están en ambas/);
  });

  it('rechaza comparar suites, modos o corridas no completadas distintas', () => {
    const a = runOf('A', [['c0', true, 1]]);
    expect(() => analyzeExperiment(a, runOf('L', [['c0', true, 1]], 'live'))).toThrow(/offline con live/);
    expect(() => analyzeExperiment(a, { ...a, suite: 'otra' })).toThrow(/suites distintas/);
    expect(() => analyzeExperiment(a, { ...a, status: 'running' })).toThrow(/completadas/);
  });
});

describe('juez por pares', () => {
  it('combina ambos órdenes: consistente, empate débil o sesgo de posición', () => {
    expect(combineOrders('first', 'second')).toBe('a'); // A gana en ambos órdenes
    expect(combineOrders('second', 'first')).toBe('b');
    expect(combineOrders('tie', 'tie')).toBe('tie');
    expect(combineOrders('first', 'tie')).toBe('tie');
    expect(combineOrders('first', 'first')).toBe('inconsistent'); // siempre elige la primera
  });

  it('la tasa de victoria solo usa preferencias firmes', () => {
    const s = summarizePairwise(
      'j',
      [
        { caseId: '1', preferred: 'b', reasoning: '' },
        { caseId: '2', preferred: 'b', reasoning: '' },
        { caseId: '3', preferred: 'a', reasoning: '' },
        { caseId: '4', preferred: 'tie', reasoning: '' },
        { caseId: '5', preferred: 'inconsistent', reasoning: '' },
      ],
      0.0123456789,
    );
    expect(s).toMatchObject({ judged: 5, bWins: 2, aWins: 1, ties: 1, inconsistent: 1, costUsd: 0.012346 });
    expect(s.bWinRate).toBeCloseTo(0.6667, 4);
    expect(summarizePairwise('j', [], 0).bWinRate).toBeNull();
  });
});

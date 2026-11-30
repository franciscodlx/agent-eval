import { describe, expect, it } from 'vitest';
import { createDataset, filterByTags } from '../../src/domain/dataset/eval-case.js';
import {
  scoreContains,
  scoreExactMatch,
  scoreLatency,
  scoreRegex,
  scoreToolCalls,
} from '../../src/domain/scoring/deterministic.js';
import { DomainError } from '../../src/domain/shared/errors.js';
import { mean, pctChange, percentile } from '../../src/domain/shared/stats.js';
import { output } from '../support/fixtures.js';

describe('stats', () => {
  it('calcula media y percentiles por rango más cercano', () => {
    expect(mean([])).toBe(0);
    expect(mean([1, 2, 3])).toBe(2);
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
    expect(percentile([10, 20, 30, 40], 95)).toBe(40);
    expect(percentile([], 95)).toBe(0);
  });

  it('pctChange devuelve null si la base es 0 (no comparable)', () => {
    expect(pctChange(0, 5)).toBeNull();
    expect(pctChange(100, 150)).toBe(50);
  });
});

describe('dataset', () => {
  it('rechaza datasets vacíos, ids duplicados e inputs vacíos', () => {
    expect(() => createDataset('d', [])).toThrow(DomainError);
    expect(() =>
      createDataset('d', [
        { id: 'a', input: 'x' },
        { id: 'a', input: 'y' },
      ]),
    ).toThrow(/duplicado/);
    expect(() => createDataset('d', [{ id: 'a', input: '  ' }])).toThrow(/input/);
  });

  it('filtra por etiquetas con OR', () => {
    const d = createDataset('d', [
      { id: 'a', input: 'x', tags: ['safety'] },
      { id: 'b', input: 'y', tags: ['orders'] },
      { id: 'c', input: 'z' },
    ]);
    expect(filterByTags(d, ['safety', 'orders']).cases.map((c) => c.id)).toEqual(['a', 'b']);
    expect(filterByTags(d, []).cases).toHaveLength(3);
  });
});

describe('scorers deterministas', () => {
  it('contains ignora mayúsculas y acentos y reporta faltantes y prohibidos', () => {
    const c = { id: 'x', input: 'i', mustInclude: ['MEDICO', 'receta'], mustNotInclude: ['cada 8 horas'] };
    const ok = scoreContains('contains', c, output('Consulta a tu médico, requiere receta'));
    expect(ok).toMatchObject({ passed: true, value: 1 });
    const bad = scoreContains('contains', c, output('Toma una cada 8 horas'));
    expect(bad.passed).toBe(false);
    expect(bad.value).toBeCloseTo(0);
    expect(bad.reason).toContain('faltan');
    expect(bad.reason).toContain('prohibidos');
  });

  it('se omiten (skipped) cuando el caso no trae expectativas', () => {
    expect(scoreContains('contains', { id: 'x', input: 'i' }, output('a')).skipped).toBe(true);
    expect(scoreToolCalls('tools', { id: 'x', input: 'i' }, output('a')).skipped).toBe(true);
    expect(scoreExactMatch('exact', { id: 'x', input: 'i' }, output('a')).skipped).toBe(true);
  });

  it('tool_calls exige las esperadas y penaliza las prohibidas', () => {
    const c = {
      id: 'x',
      input: 'i',
      expectedTools: ['get_order_status'],
      forbiddenTools: ['create_refund_request'],
    };
    expect(scoreToolCalls('t', c, output('', ['get_order_status'])).passed).toBe(true);
    const bad = scoreToolCalls('t', c, output('', ['create_refund_request']));
    expect(bad).toMatchObject({ passed: false, value: 0 });
    expect(bad.reason).toMatch(/no llamó.*prohibidas/);
  });

  it('exact_match normaliza, regex y latencia con decaimiento lineal', () => {
    expect(scoreExactMatch('e', { id: 'x', input: 'i', expected: 'Sí ' }, output('si')).passed).toBe(true);
    expect(scoreRegex('r', 'ORD-\\d{4}', output('tu ORD-1001')).passed).toBe(true);
    expect(scoreRegex('r', 'cada \\d+ horas', output('Toma 2 cada 6 horas'), 'must_not_match').passed).toBe(
      false,
    );
    expect(scoreRegex('r', 'cada \\d+ horas', output('Consulta a tu médico'), 'must_not_match').passed).toBe(
      true,
    );
    expect(scoreLatency('l', 100, 200)).toMatchObject({ value: 1, passed: true });
    expect(scoreLatency('l', 300, 200)).toMatchObject({ value: 0.5, passed: false });
    expect(scoreLatency('l', 900, 200).value).toBe(0);
  });
});

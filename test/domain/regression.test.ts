import { describe, expect, it } from 'vitest';
import { compareRuns } from '../../src/domain/regression/compare.js';
import { isCasePassed, summarize } from '../../src/domain/run/eval-run.js';
import { DomainError } from '../../src/domain/shared/errors.js';
import type { RegressionGates } from '../../src/domain/suite/suite.js';
import { caseResult, completedRun, output } from '../support/fixtures.js';

const gates: RegressionGates = {
  minPassRate: 0.5,
  maxPassRateDrop: 0.05,
  maxScoreDrop: 0.1,
  maxNewFailures: 0,
  maxLatencyP95IncreasePct: 50,
  maxCostIncreasePct: 30,
};

const gate = (report: ReturnType<typeof compareRuns>, name: string) =>
  report.gates.find((g) => g.gate === name);

describe('summarize', () => {
  it('agrega pass rate, scorers (sin skipped), latencias, costo y tokens', () => {
    const s = summarize([
      caseResult('a', true, { latencyMs: 100 }),
      caseResult('b', false, {
        latencyMs: 300,
        scores: [
          { scorer: 'quality', value: 0, passed: false, reason: '' },
          { scorer: 'contains', value: 0, passed: true, reason: '', skipped: true },
        ],
      }),
      caseResult('c', false, { output: null, scores: [], error: 'x', latencyMs: 50 }),
    ]);
    expect(s).toMatchObject({
      total: 3,
      passed: 1,
      failed: 2,
      errored: 1,
      latencyP95Ms: 300,
      totalTokens: 240,
    });
    expect(s.passRate).toBeCloseTo(1 / 3, 3);
    expect(s.scorers).toEqual([{ scorer: 'quality', mean: 0.5, passRate: 0.5, evaluated: 2 }]);
  });

  it('un caso con error nunca aprueba', () => {
    expect(isCasePassed([], 'fallo')).toBe(false);
    expect(isCasePassed([{ scorer: 'x', value: 0, passed: false, reason: '', skipped: true }])).toBe(true);
  });
});

describe('compareRuns', () => {
  const baseline = completedRun('base', [
    caseResult('a', true),
    caseResult('b', true),
    caseResult('c', false),
  ]);

  it('pasa cuando no hay regresión y detecta casos arreglados', () => {
    const candidate = completedRun('cand', [
      caseResult('a', true),
      caseResult('b', true),
      caseResult('c', true),
    ]);
    const report = compareRuns(candidate, baseline, gates);
    expect(report.verdict).toBe('pass');
    expect(report.caseDiffs).toEqual([{ caseId: 'c', change: 'fixed' }]);
  });

  it('falla con casos que antes aprobaban (new_failures) y caída de pass rate', () => {
    const candidate = completedRun('cand', [
      caseResult('a', true),
      caseResult('b', false),
      caseResult('c', false),
    ]);
    const report = compareRuns(candidate, baseline, gates);
    expect(report.verdict).toBe('fail');
    expect(gate(report, 'new_failures')).toMatchObject({ status: 'fail', actual: 1 });
    expect(gate(report, 'pass_rate_drop')?.status).toBe('fail');
    expect(gate(report, 'score_drop:quality')?.status).toBe('fail');
  });

  it('falla por latencia p95 y por costo aunque la calidad se mantenga', () => {
    const slow = [
      caseResult('a', true, { latencyMs: 500, output: output('ok', [], 0.01) }),
      caseResult('b', true),
      caseResult('c', false),
    ];
    const report = compareRuns(completedRun('cand', slow), baseline, gates);
    expect(gate(report, 'latency_p95_increase')?.status).toBe('fail');
    expect(gate(report, 'cost_increase')?.status).toBe('fail');
  });

  it('sin baseline solo aplica gates absolutos y marca el resto como skipped', () => {
    const report = compareRuns(
      completedRun('cand', [caseResult('a', false), caseResult('b', false)]),
      null,
      gates,
    );
    expect(gate(report, 'min_pass_rate')?.status).toBe('fail');
    expect(gate(report, 'new_failures')?.status).toBe('skipped');
    expect(report.warnings[0]).toMatch(/No hay baseline/);
  });

  it('no compara corridas de distinto modo (live vs offline)', () => {
    const live = completedRun('cand', [caseResult('a', false)], 'live');
    const report = compareRuns(live, baseline, { maxNewFailures: 0 });
    expect(gate(report, 'new_failures')?.status).toBe('skipped');
    expect(report.warnings.join(' ')).toMatch(/no son comparables/);
  });

  it('reporta casos añadidos y eliminados', () => {
    const candidate = completedRun('cand', [
      caseResult('a', true),
      caseResult('b', true),
      caseResult('d', true),
    ]);
    const changes = compareRuns(candidate, baseline, {}).caseDiffs.map((d) => `${d.caseId}:${d.change}`);
    expect(changes).toEqual(['d:added', 'c:removed']);
  });

  it('exige corridas completadas', () => {
    const running = { ...baseline, status: 'running' as const };
    expect(() => compareRuns(running, null, gates)).toThrow(DomainError);
  });
});

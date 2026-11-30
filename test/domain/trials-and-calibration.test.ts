import { describe, expect, it } from 'vitest';
import {
  calibrationGates,
  computeAgreement,
  type LabeledVerdict,
} from '../../src/domain/calibration/calibration.js';
import { compareRuns } from '../../src/domain/regression/compare.js';
import { aggregateAttempts, isFlaky, summarize, type CaseAttempt } from '../../src/domain/run/eval-run.js';
import { caseResult, completedRun, output } from '../support/fixtures.js';

const attempt = (passed: boolean, overrides: Partial<CaseAttempt> = {}): CaseAttempt => ({
  output: output(passed ? 'ok' : 'mal', [], 0.002),
  scores: [{ scorer: 'quality', value: passed ? 1 : 0, passed, reason: '' }],
  passed,
  latencyMs: 100,
  traceId: (passed ? 'a' : 'b').repeat(32),
  ...overrides,
});
const base = { caseId: 'c1', input: 'hola', tags: [] };

describe('repeticiones (trials)', () => {
  it('pass^k: el caso aprueba solo si aprueba en todas; la representativa es la primera que falló', () => {
    const result = aggregateAttempts(base, [attempt(true), attempt(false), attempt(true)]);
    expect(result.passed).toBe(false);
    expect(result.traceId).toBe('b'.repeat(32));
    expect(result.attempts).toHaveLength(3);
    expect(isFlaky(result)).toBe(true);
  });

  it('con una sola repetición no guarda attempts (baselines pequeños) y nunca es flaky', () => {
    const result = aggregateAttempts(base, [attempt(true)]);
    expect(result).not.toHaveProperty('attempts');
    expect(isFlaky(result)).toBe(false);
    expect(isFlaky(aggregateAttempts(base, [attempt(false), attempt(false)]))).toBe(false);
    expect(() => aggregateAttempts(base, [])).toThrow(/repeticiones/);
  });

  it('el resumen cuenta todas las ejecuciones: scorers, costo, pass@1 y flaky', () => {
    const flaky = aggregateAttempts(base, [attempt(true), attempt(false), attempt(true)]);
    const stable = aggregateAttempts({ ...base, caseId: 'c2' }, [
      attempt(true),
      attempt(true),
      attempt(true),
    ]);
    const s = summarize([flaky, stable]);
    expect(s).toMatchObject({ total: 2, passed: 1, passRate: 0.5, trials: 3, attempts: 6, flaky: 1 });
    expect(s.attemptPassRate).toBe(0.8333);
    expect(s.scorers[0]).toMatchObject({ scorer: 'quality', evaluated: 6 });
    expect(s.totalCostUsd).toBe(0.012);
  });

  it('gate de flaky: skipped con 1 repetición, falla si supera el máximo', () => {
    const single = completedRun('one', [caseResult('a', true)]);
    expect(compareRuns(single, null, { maxFlakyCases: 0 }).gates[0]).toMatchObject({
      gate: 'flaky_cases',
      status: 'skipped',
    });

    const flaky = completedRun('three', [aggregateAttempts(base, [attempt(true), attempt(false)])]);
    const report = compareRuns(flaky, null, { maxFlakyCases: 0 });
    expect(report.gates[0]).toMatchObject({ gate: 'flaky_cases', status: 'fail', actual: 1 });
    expect(report.verdict).toBe('fail');
  });

  it('compara costo por ejecución y avisa si baseline y candidata tienen distintas repeticiones', () => {
    const baseline = completedRun('base', [
      aggregateAttempts(base, [attempt(true)]),
      aggregateAttempts({ ...base, caseId: 'c2' }, [attempt(true)]),
    ]);
    const candidate = completedRun('cand', [
      aggregateAttempts(base, [attempt(true), attempt(true), attempt(true)]),
      aggregateAttempts({ ...base, caseId: 'c2' }, [attempt(true), attempt(true), attempt(true)]),
    ]);
    const report = compareRuns(candidate, baseline, { maxCostIncreasePct: 10 });
    // El costo total se triplica, pero por ejecución es el mismo: no es regresión.
    expect(report.gates[0]).toMatchObject({ gate: 'cost_increase', status: 'pass', actual: 0 });
    expect(report.warnings.join(' ')).toMatch(/1 repetición\(es\).*candidata con 3/);
  });
});

const verdict = (humanPass: boolean, judgePass: boolean, i: number): LabeledVerdict => ({
  exampleId: `e${i}`,
  humanPass,
  judgePass,
  judgeScore: judgePass ? 1 : 0,
  reason: '',
});
const verdicts = (pairs: [boolean, boolean, number][]): LabeledVerdict[] =>
  pairs.flatMap(([h, j, n]) => Array.from({ length: n }, (_, i) => verdict(h, j, i)));

describe('calibración del juez', () => {
  it('calcula acuerdo, kappa de Cohen y tasas de falsos aprobados/reprobados', () => {
    // 20 ejemplos: 8 ✔→✔, 2 ✔→✖, 3 ✖→✔, 7 ✖→✖.
    const m = computeAgreement(
      verdicts([
        [true, true, 8],
        [true, false, 2],
        [false, true, 3],
        [false, false, 7],
      ]),
    );
    expect(m).toMatchObject({ n: 20, agreement: 0.75, truePass: 8, falseFail: 2, falsePass: 3, trueFail: 7 });
    // po = 0.75; pe = 0.5·0.55 + 0.5·0.45 = 0.5 → kappa = 0.5
    expect(m.kappa).toBe(0.5);
    expect(m.falsePassRate).toBe(0.3);
    expect(m.falseFailRate).toBe(0.2);
  });

  it('kappa es null si ambos evaluadores dan siempre la misma etiqueta; sin reprobados no hay tasa', () => {
    const m = computeAgreement(verdicts([[true, true, 5]]));
    expect(m).toMatchObject({ agreement: 1, kappa: null, falsePassRate: null });
    expect(computeAgreement([])).toMatchObject({ n: 0, agreement: 0, kappa: null });
  });

  it('aplica umbrales; lo no calculable queda skipped, nunca pass', () => {
    const good = computeAgreement(
      verdicts([
        [true, true, 9],
        [false, false, 9],
        [false, true, 1],
      ]),
    );
    const ok = calibrationGates(good, {
      dataset: 'x',
      minAgreement: 0.9,
      minKappa: 0.8,
      maxFalsePassRate: 0.1,
    });
    expect(ok.verdict).toBe('pass');
    expect(ok.gates.map((g) => g.status)).toEqual(['pass', 'pass', 'pass']);

    const strict = calibrationGates(good, { dataset: 'x', maxFalsePassRate: 0.05 });
    expect(strict).toMatchObject({
      verdict: 'fail',
      gates: [{ gate: 'max_false_pass_rate', status: 'fail' }],
    });

    const allPass = calibrationGates(computeAgreement(verdicts([[true, true, 3]])), {
      dataset: 'x',
      minKappa: 0.5,
      maxFalsePassRate: 0.1,
    });
    expect(allPass.gates.map((g) => g.status)).toEqual(['skipped', 'skipped']);
    expect(allPass.verdict).toBe('pass');
  });
});

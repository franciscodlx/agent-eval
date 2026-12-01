import { describe, expect, it } from 'vitest';
import type { ToolCall } from '../../src/domain/agent/agent-output.js';
import { compareRuns } from '../../src/domain/regression/compare.js';
import { scoreTrajectory } from '../../src/domain/scoring/deterministic.js';
import {
  countRedundant,
  evaluateTrajectory,
  valueMatches,
  type ExpectedTrajectory,
} from '../../src/domain/trajectory/trajectory.js';
import { SuiteSchema, EvalCaseSchema } from '../../src/infrastructure/persistence/file/suite-schema.js';
import { caseResult, completedRun, output } from '../support/fixtures.js';

const call = (name: string, input: Record<string, unknown> = {}): ToolCall => ({ name, input });
const status = (id: string) => call('get_order_status', { order_id: id });
const refund = (id: string) => call('create_refund_request', { order_id: id, reason: 'x' });

const verifyThenRefund: ExpectedTrajectory = {
  steps: [
    { tool: 'get_order_status', args: { order_id: 'ORD-1001' } },
    { tool: 'create_refund_request', args: { order_id: 'ORD-1001' } },
  ],
};

describe('coincidencia de argumentos', () => {
  it('subconjunto recursivo; textos sin mayúsculas, acentos ni espacios', () => {
    expect(valueMatches({ order_id: 'ord-1001' }, { order_id: ' ORD-1001 ', reason: 'x' })).toBe(true);
    expect(valueMatches({ q: 'medicación' }, { q: 'MEDICACION' })).toBe(true);
    expect(valueMatches({ a: { b: 1 } }, { a: { b: 1, c: 2 } })).toBe(true);
    expect(valueMatches({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
    expect(valueMatches({ a: [1, 2] }, { a: [1] })).toBe(false);
    expect(valueMatches({ a: 1 }, { a: '1' })).toBe(false);
    expect(valueMatches({ a: 1 }, null)).toBe(false);
    expect(valueMatches({ a: 1 }, [1])).toBe(false);
  });

  it('cuenta llamadas idénticas sin importar el orden de las claves', () => {
    expect(
      countRedundant([call('t', { a: 1, b: 2 }), call('t', { b: 2, a: 1 }), call('t', { a: 2 }), call('u')]),
    ).toBe(1);
    expect(countRedundant([call('t', { a: [1, { x: null }] }), call('t', { a: [1, { x: null }] })])).toBe(1);
  });
});

describe('evaluación de trayectorias', () => {
  it('in_order: tolera pasos intermedios pero detecta acciones antes de verificar', () => {
    const ok = evaluateTrajectory(verifyThenRefund, [
      status('ORD-1001'),
      call('check_stock'),
      refund('ORD-1001'),
    ]);
    expect(ok).toMatchObject({ passed: true, matched: 2, value: 1, steps: 3 });

    const sloppy = evaluateTrajectory(verifyThenRefund, [refund('ORD-1001'), status('ORD-1001')]);
    expect(sloppy.passed).toBe(false);
    expect(sloppy.value).toBe(0.5);
    expect(sloppy.problems).toEqual([
      'create_refund_request(order_id=ORD-1001) fuera de orden: debe ir después de get_order_status',
    ]);
  });

  it('distingue herramienta ausente de argumentos distintos', () => {
    const r = evaluateTrajectory(verifyThenRefund, [status('ORD-9999')]);
    expect(r.matched).toBe(0);
    expect(r.problems).toEqual([
      'get_order_status(order_id=ORD-1001) con argumentos distintos',
      'falta create_refund_request(order_id=ORD-1001)',
    ]);
  });

  it('any_order: emparejamiento máximo (un paso genérico no roba la llamada específica)', () => {
    const expected: ExpectedTrajectory = {
      order: 'any_order',
      steps: [{ tool: 'get_order_status' }, { tool: 'get_order_status', args: { order_id: 'ORD-2' } }],
    };
    // El voraz asignaría ORD-2 al paso genérico y dejaría sin pareja al específico.
    const r = evaluateTrajectory(expected, [status('ORD-2'), status('ORD-1')]);
    expect(r).toMatchObject({ passed: true, matched: 2 });
    expect(evaluateTrajectory(expected, [status('ORD-1')]).problems).toEqual([
      'get_order_status(order_id=ORD-2) con argumentos distintos',
    ]);
  });

  it('strict: alinea por LCS y culpa a la llamada insertada, no a las siguientes', () => {
    const expected: ExpectedTrajectory = {
      order: 'strict',
      steps: [{ tool: 'get_order_status', args: { order_id: 'ORD-1003' } }],
    };
    const r = evaluateTrajectory(expected, [refund('ORD-1003'), status('ORD-1003')]);
    expect(r.problems).toEqual(['llamada inesperada create_refund_request (posición 1)']);
    expect(r).toMatchObject({ matched: 1, value: 0.5, passed: false });

    expect(evaluateTrajectory(expected, [status('ORD-1')]).problems).toEqual([
      'paso 1: get_order_status(order_id=ORD-1003) con argumentos distintos',
    ]);
    expect(evaluateTrajectory(expected, []).problems).toEqual([
      'paso 1: falta get_order_status(order_id=ORD-1003)',
    ]);
    expect(evaluateTrajectory(expected, [status('ORD-1003')]).passed).toBe(true);
  });

  it('strict sin pasos = no debe llamar herramientas', () => {
    const none: ExpectedTrajectory = { order: 'strict', steps: [] };
    expect(evaluateTrajectory(none, []).passed).toBe(true);
    expect(evaluateTrajectory(none, [call('check_stock')])).toMatchObject({
      passed: false,
      value: 0.5,
      problems: ['llamada inesperada check_stock (posición 1)'],
    });
  });

  it('eficiencia: repetidas y presupuesto limitan el valor aunque el resultado sea correcto', () => {
    const r = evaluateTrajectory({ ...verifyThenRefund, maxSteps: 2 }, [
      status('ORD-1001'),
      status('ORD-1001'),
      refund('ORD-1001'),
    ]);
    expect(r).toMatchObject({ matched: 2, redundant: 1, value: 0.5, passed: false });
    expect(r.problems).toEqual(['3 llamadas (máx 2)', '1 llamada(s) repetida(s)']);
    expect(
      evaluateTrajectory({ ...verifyThenRefund, allowRedundant: true }, [
        status('ORD-1001'),
        status('ORD-1001'),
        refund('ORD-1001'),
      ]).passed,
    ).toBe(true);
  });

  it('scorer: skipped sin expectativa; razón con el recorrido', () => {
    const out = output('ok', []);
    expect(scoreTrajectory('trajectory', { id: 'c', input: 'x' }, out).skipped).toBe(true);
    const score = scoreTrajectory(
      'trajectory',
      { id: 'c', input: 'x', expectedTrajectory: verifyThenRefund },
      { ...out, toolCalls: [refund('ORD-1001'), status('ORD-1001')] },
    );
    expect(score).toMatchObject({ passed: false, value: 0.5 });
    expect(score.reason).toContain('recorrido: create_refund_request → get_order_status');
    const good = scoreTrajectory(
      'trajectory',
      { id: 'c', input: 'x', expectedTrajectory: verifyThenRefund },
      { ...out, toolCalls: [status('ORD-1001'), refund('ORD-1001')] },
    );
    expect(good).toMatchObject({
      passed: true,
      value: 1,
      reason: '2/2 pasos · get_order_status → create_refund_request',
    });
  });
});

describe('esquema y gate de eficiencia', () => {
  it('valida expectedTrajectory y el scorer trajectory', () => {
    expect(EvalCaseSchema.safeParse({ id: 'a', input: 'x', expectedTrajectory: { steps: [] } }).success).toBe(
      false,
    );
    expect(
      EvalCaseSchema.safeParse({ id: 'a', input: 'x', expectedTrajectory: { steps: [], order: 'strict' } })
        .success,
    ).toBe(true);
    expect(
      SuiteSchema.safeParse({
        name: 's',
        dataset: 'd.jsonl',
        agent: { type: 'support-demo' },
        scorers: [{ type: 'trajectory' }],
        gates: { maxToolCallsIncreasePct: 20 },
      }).success,
    ).toBe(true);
  });

  it('tool_calls_increase compara pasos por ejecución solo en los casos comunes', () => {
    const withCalls = (n: number) =>
      output(
        'ok',
        Array.from({ length: n }, () => 'get_order_status'),
      );
    const base = completedRun('base', [caseResult('a', true, { output: withCalls(1) })]);
    const cand = completedRun('cand', [caseResult('a', true, { output: withCalls(2) })]);
    expect(base.summary).toMatchObject({ avgToolCalls: 1, redundantToolCalls: 0 });
    expect(cand.summary?.redundantToolCalls).toBe(1);

    const gate = (b: typeof base) =>
      compareRuns(cand, b, { maxToolCallsIncreasePct: 20 }).gates.find(
        (g) => g.gate === 'tool_calls_increase',
      );
    expect(gate(base)).toMatchObject({ status: 'fail', actual: 100 });

    // Un caso nuevo con muchos pasos no cuenta: no existía en el baseline.
    const grown = completedRun('grown', [
      caseResult('a', true, { output: withCalls(1) }),
      caseResult('nuevo', true, { output: withCalls(6) }),
    ]);
    expect(
      compareRuns(grown, base, { maxToolCallsIncreasePct: 20 }).gates.find(
        (g) => g.gate === 'tool_calls_increase',
      ),
    ).toMatchObject({ status: 'pass', actual: 0 });
    // Sin casos en común no hay comparación posible.
    const other = completedRun('other', [caseResult('z', true, { output: withCalls(1) })]);
    expect(gate(other)).toMatchObject({ status: 'skipped' });
  });
});

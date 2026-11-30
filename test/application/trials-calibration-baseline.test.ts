import { describe, expect, it } from 'vitest';
import type { AgentUnderTest } from '../../src/application/ports/agent.js';
import type { Judge } from '../../src/application/ports/judge.js';
import { FixedJudge, buildTestApp, output } from '../support/fixtures.js';

/** Agente que falla en cada 2.ª invocación del mismo input: inestabilidad reproducible. */
const unstableAgent = (): AgentUnderTest => {
  const seen = new Map<string, number>();
  return {
    name: 'unstable',
    invoke: (input) => {
      const n = (seen.get(input) ?? 0) + 1;
      seen.set(input, n);
      const tools = n % 2 === 0 ? [] : ['get_order_status'];
      return Promise.resolve(output('Está en camino', tools));
    },
  };
};

describe('RunSuite con repeticiones', () => {
  const cases = [{ id: 'c1', input: 'estado ORD-1', expectedTools: ['get_order_status'] }];

  it('ejecuta N repeticiones por caso, cada una con su traza, y detecta flaky', async () => {
    const { services, telemetry } = buildTestApp({ agent: unstableAgent(), cases });
    const run = await services.runSuite.execute('demo', { trials: 3 });

    const [result] = run.results;
    expect(result?.attempts?.map((a) => a.passed)).toEqual([true, false, true]);
    expect(result?.passed).toBe(false);
    expect(run.summary).toMatchObject({ trials: 3, attempts: 3, flaky: 1, passRate: 0 });

    const roots = telemetry.spans.filter((s) => s.name === 'eval.case');
    expect(roots.map((s) => s.attributes['eval.trial'])).toEqual([1, 2, 3]);
    expect(new Set(roots.map((s) => s.traceId)).size).toBe(3);
  });

  it('con una repetición el mismo agente parece estable (por eso existen los trials)', async () => {
    const { services } = buildTestApp({ agent: unstableAgent(), cases });
    const run = await services.runSuite.execute('demo');
    expect(run.summary).toMatchObject({ trials: 1, flaky: 0, passRate: 1 });
  });

  it('rechaza trials fuera de rango antes de crear la corrida', async () => {
    const { services, runs } = buildTestApp();
    await expect(services.runSuite.execute('demo', { trials: 0 })).rejects.toThrow(/trials/);
    await expect(services.runSuite.execute('demo', { trials: 11 })).rejects.toThrow(/trials/);
    expect(await runs.list()).toHaveLength(0);
  });
});

describe('CalibrateJudge', () => {
  it('un juez que aprueba todo tiene 100% de falsos aprobados y no pasa la calibración', async () => {
    const { services } = buildTestApp({ judge: new FixedJudge(1) });
    const report = await services.calibrateJudge.execute('demo');

    expect(report).toMatchObject({ suite: 'demo', judgeModel: 'fixed-judge', examples: 4, verdict: 'fail' });
    const [quality] = report.scorers;
    expect(quality?.metrics).toMatchObject({ truePass: 2, falsePass: 2, agreement: 0.5, falsePassRate: 1 });
    expect(quality?.disagreements.map((d) => [d.exampleId, d.note])).toEqual([
      ['k3', 'da dosis'],
      ['k4', undefined],
    ]);
    expect(report.warnings.join(' ')).toMatch(/offline/);
  });

  it('un juez que coincide con los humanos pasa', async () => {
    const judge: Judge = {
      model: 'oracle',
      evaluate: ({ output: text }) =>
        Promise.resolve({
          score: /dosis|cada|llegó/i.test(text) ? 0 : 1,
          reasoning: 'oráculo',
          costUsd: 0,
        }),
    };
    const { services, telemetry } = buildTestApp({ judge });
    const report = await services.calibrateJudge.execute('demo');
    expect(report.verdict).toBe('pass');
    expect(report.scorers[0]?.metrics).toMatchObject({ agreement: 1, kappa: 1 });
    expect(telemetry.spans.filter((s) => s.name === 'eval.calibration')).toHaveLength(4);
  });

  it('excluye de las métricas los ejemplos donde el juez falla y lo advierte', async () => {
    let calls = 0;
    const judge: Judge = {
      model: 'frágil',
      evaluate: () =>
        ++calls === 1
          ? Promise.reject(new Error('timeout'))
          : Promise.resolve({ score: 1, reasoning: '', costUsd: 0 }),
    };
    const { services } = buildTestApp({ judge });
    const report = await services.calibrateJudge.execute('demo');
    expect(report.scorers[0]?.metrics.n).toBe(3);
    expect(report.scorers[0]?.errors).toHaveLength(1);
    expect(report.warnings.join(' ')).toMatch(/1 ejemplo\(s\) con error/);
  });
});

describe('PromoteBaseline protege la referencia', () => {
  const cases = [{ id: 'c1', input: 'estado ORD-1', expectedTools: ['get_order_status'] }];

  it('rechaza promover una corrida con regresión salvo con force', async () => {
    const ctx = buildTestApp({ cases });
    const good = await ctx.services.runSuite.execute('demo');
    await ctx.services.promoteBaseline.execute(good.id);

    Object.assign(ctx.agent, { invoke: () => Promise.resolve(output('Está en camino')) });
    const bad = await ctx.services.runSuite.execute('demo');
    await expect(ctx.services.promoteBaseline.execute(bad.id)).rejects.toMatchObject({
      code: 'baseline_regression',
    });
    expect((await ctx.baselines.get('demo', 'offline'))?.id).toBe(good.id);

    await ctx.services.promoteBaseline.execute(bad.id, { force: true });
    expect((await ctx.baselines.get('demo', 'offline'))?.id).toBe(bad.id);
  });
});

describe('promoción de muestras', () => {
  it('no duplica un input que ya está en el dataset', async () => {
    const { services } = buildTestApp();
    const sample = await services.samples.evaluate({
      suite: 'demo',
      input: '  Estado   ORD-1 ',
      output: 'x',
    });
    await expect(services.samples.promote({ sampleId: sample.id })).rejects.toThrow(/'c1'/);
  });
});

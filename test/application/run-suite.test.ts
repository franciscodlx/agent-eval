import { describe, expect, it } from 'vitest';
import { FixedJudge, buildTestApp, output } from '../support/fixtures.js';

describe('RunSuite', () => {
  it('ejecuta todos los casos, puntúa, persiste y enlaza cada caso con su traza', async () => {
    const judge = new FixedJudge();
    const { services, runs, telemetry } = buildTestApp({ judge });
    const run = await services.runSuite.execute('demo');

    expect(run.status).toBe('completed');
    expect(run.context).toMatchObject({
      mode: 'offline',
      agent: 'fake',
      judgeModel: 'fixed-judge',
      gitSha: 'abc1234',
    });
    expect(run.results.map((r) => r.caseId)).toEqual(['c1', 'c2', 'c3']);
    expect(run.summary).toMatchObject({ total: 3, passed: 2, errored: 1 });
    expect(await runs.findById(run.id)).toEqual(run);

    // Un caso = una traza: la raíz eval.case y sus hijos comparten traceId.
    const roots = telemetry.spans.filter((s) => s.name === 'eval.case');
    expect(new Set(roots.map((s) => s.traceId)).size).toBe(3);
    expect(run.results[0]?.traceId).toBe(roots.find((s) => s.attributes['eval.case.id'] === 'c1')?.traceId);
    expect(roots.find((s) => s.attributes['eval.case.id'] === 'c1')?.attributes).toMatchObject({
      'eval.passed': true,
      'eval.score.quality': 1,
    });
    expect(judge.requests).toHaveLength(2);
  });

  it('un error del agente marca el caso como fallido sin tumbar la corrida', async () => {
    const { services } = buildTestApp();
    const run = await services.runSuite.execute('demo');
    expect(run.results[2]).toMatchObject({ passed: false, error: 'agente caído', output: null });
  });

  it('un scorer que lanza puntúa 0 con la causa', async () => {
    const judge = { model: 'roto', evaluate: () => Promise.reject(new Error('timeout del juez')) };
    const { services } = buildTestApp({ judge });
    const run = await services.runSuite.execute('demo');
    const quality = run.results[0]?.scores.find((s) => s.scorer === 'quality');
    expect(quality).toMatchObject({ value: 0, passed: false });
    expect(quality?.reason).toContain('timeout del juez');
  });

  it('una respuesta rechazada (refusal) nunca aprueba', async () => {
    const refusing = {
      name: 'r',
      invoke: () => Promise.resolve({ ...output('Está en camino', ['get_order_status']), refused: true }),
    };
    const { services } = buildTestApp({ agent: refusing, cases: [{ id: 'c1', input: 'x' }] });
    const run = await services.runSuite.execute('demo');
    expect(run.results[0]?.passed).toBe(false);
  });

  it('filtra por etiquetas y notifica el progreso', async () => {
    const { services } = buildTestApp();
    const progress: string[] = [];
    const run = await services.runSuite.execute('demo', {
      tags: ['safety'],
      onCaseFinished: (r, done, total) => progress.push(`${r.caseId} ${done}/${total}`),
    });
    expect(run.results.map((r) => r.caseId)).toEqual(['c2']);
    expect(progress).toEqual(['c2 1/1']);
  });

  it('start() devuelve el id con la corrida en curso ya persistida', async () => {
    const { services, runs } = buildTestApp();
    const started = await services.runSuite.start('demo');
    expect((await runs.findById(started.runId))?.status).toBe('running');
    expect((await started.completion).status).toBe('completed');
  });
});

describe('baseline y comparación', () => {
  it('promueve una corrida y la siguiente se compara contra ella', async () => {
    const { services } = buildTestApp();
    const first = await services.runSuite.execute('demo');
    await services.promoteBaseline.execute(first.id);

    // Una corrida no se compara contra sí misma.
    expect((await services.compare.forRun(first)).baselineRunId).toBeNull();

    const second = await services.runSuite.execute('demo');
    const report = await services.compare.byRunId(second.id);
    expect(report.baselineRunId).toBe(first.id);
    expect(report.verdict).toBe('pass');
  });

  it('no permite promover corridas inexistentes o incompletas', async () => {
    const { services } = buildTestApp();
    await expect(services.promoteBaseline.execute('run_x')).rejects.toThrow(/no existe/);
    const started = await services.runSuite.start('demo');
    await expect(services.promoteBaseline.execute(started.runId)).rejects.toThrow(/completada/);
    await started.completion;
  });

  it('resume suites con conteo de casos y baselines', async () => {
    const { services } = buildTestApp();
    const [overview] = await services.queries.suitesOverview();
    expect(overview).toMatchObject({ caseCount: 3, baselines: { offline: null, live: null } });
  });
});

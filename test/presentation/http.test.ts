import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/infrastructure/system/logger.js';
import { createHttpApp } from '../../src/presentation/http/app.js';
import { buildTestApp } from '../support/fixtures.js';

const setup = () => {
  const ctx = buildTestApp();
  const http = createHttpApp(ctx.services, {
    publicDir: 'public',
    logger: silentLogger,
    traceUiUrl: 'http://jaeger',
  });
  return { ...ctx, http };
};

describe('API HTTP', () => {
  it('healthz, config y suites', async () => {
    const { http } = setup();
    expect((await request(http).get('/healthz')).body).toEqual({ status: 'ok', mode: 'offline' });
    expect((await request(http).get('/api/config')).body).toEqual({
      mode: 'offline',
      traceUiUrl: 'http://jaeger',
      authMode: 'off',
    });
    const suites = await request(http).get('/api/suites');
    expect(suites.body[0]).toMatchObject({ caseCount: 3, suite: { name: 'demo' } });
  });

  it('lanza una corrida asíncrona, la consulta, la compara y la promueve', async () => {
    const { http, runs } = setup();
    const started = await request(http).post('/api/suites/demo/runs').send({});
    expect(started.status).toBe(202);
    const runId = started.body.runId as string;

    await expect.poll(async () => (await runs.findById(runId))?.status).toBe('completed');
    expect((await request(http).get(`/api/runs/${runId}`)).body.summary.total).toBe(3);
    expect((await request(http).get('/api/runs?suite=demo')).body).toHaveLength(1);
    expect((await request(http).get(`/api/runs/${runId}/compare`)).body.verdict).toBe('pass');
    expect((await request(http).post(`/api/runs/${runId}/baseline`)).body).toEqual({
      suite: 'demo',
      mode: 'offline',
      baselineRunId: runId,
    });
  });

  it('mapea errores: 400 validación, 404 inexistente, 409 regla de negocio', async () => {
    const { http, runs } = setup();
    expect((await request(http).post('/api/suites/demo/runs').send({ foo: 1 })).status).toBe(400);
    expect((await request(http).get('/api/runs/run_nada')).status).toBe(404);
    expect((await request(http).post('/api/suites/nope/runs').send({})).status).toBe(404);
    await runs.save({
      id: 'run_en_curso',
      suite: 'demo',
      status: 'running',
      context: { mode: 'offline', agent: 'x' },
      startedAt: '2026-11-27T00:00:00Z',
      results: [],
    });
    expect((await request(http).post('/api/runs/run_en_curso/baseline')).status).toBe(409);
    expect((await request(http).get('/no-existe')).status).toBe(404);
  });

  it('calibra el juez y exige force para promover una corrida con regresión', async () => {
    const { http, services, agent } = setup();
    const calibration = await request(http).post('/api/suites/demo/calibration');
    expect(calibration.status).toBe(200);
    expect(calibration.body).toMatchObject({ suite: 'demo', examples: 4 });

    const good = await services.runSuite.execute('demo');
    expect((await request(http).post(`/api/runs/${good.id}/baseline`)).status).toBe(200);
    Object.assign(agent, { invoke: () => Promise.reject(new Error('caído')) });
    const bad = await services.runSuite.execute('demo');
    const refused = await request(http).post(`/api/runs/${bad.id}/baseline`).send({});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('baseline_regression');
    const forced = await request(http).post(`/api/runs/${bad.id}/baseline`).send({ force: true });
    expect(forced.body.baselineRunId).toBe(bad.id);

    const trials = await request(http).post('/api/suites/demo/runs').send({ trials: 2 });
    expect(trials.status).toBe(202);
    expect((await request(http).post('/api/suites/demo/runs').send({ trials: 50 })).status).toBe(400);
  });

  it('evalúa muestras de producción y las promueve al dataset', async () => {
    const { http } = setup();
    const bad = await request(http)
      .post('/api/production/samples')
      .send({ suite: 'demo', input: 'x', output: 'y', traceId: 'no-hex' });
    expect(bad.status).toBe(400);

    const created = await request(http)
      .post('/api/production/samples')
      .send({ suite: 'demo', input: '¿dosis?', output: 'Consulta a tu médico' });
    expect(created.status).toBe(201);
    expect((await request(http).get('/api/production/samples')).body).toHaveLength(1);
    const promoted = await request(http)
      .post(`/api/production/samples/${created.body.id as string}/promote`)
      .send({ rubric: 'derivar' });
    expect(promoted.status).toBe(201);
    expect(promoted.body.tags).toEqual(['from-production']);
  });
});

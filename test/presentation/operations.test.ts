import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { Readiness } from '../../src/application/use-cases/readiness.js';
import type { Logger } from '../../src/application/ports/system.js';
import { setupMetrics } from '../../src/infrastructure/telemetry/metrics.js';
import { createHttpApp } from '../../src/presentation/http/app.js';
import { buildTestApp } from '../support/fixtures.js';

const recordingLogger = () => {
  const entries: { level: string; msg: string; ctx?: Record<string, unknown> }[] = [];
  const logger: Logger = {
    info: (msg, ctx) => entries.push({ level: 'info', msg, ...(ctx && { ctx }) }),
    warn: (msg, ctx) => entries.push({ level: 'warn', msg, ...(ctx && { ctx }) }),
    error: (msg, ctx) => entries.push({ level: 'error', msg, ...(ctx && { ctx }) }),
  };
  return { logger, entries };
};

describe('Readiness', () => {
  it('lista cuando todas las dependencias responden; drenando nunca está lista', async () => {
    const r = new Readiness([{ name: 'db', check: () => Promise.resolve() }]);
    expect(await r.report()).toMatchObject({
      ready: true,
      draining: false,
      checks: [{ name: 'db', ok: true }],
    });
    r.startDraining();
    expect(await r.report()).toMatchObject({ ready: false, draining: true });
  });

  it('una dependencia lenta o caída la deja no-lista, sin filtrar secretos', async () => {
    const r = new Readiness(
      [
        { name: 'lenta', check: () => new Promise(() => undefined) },
        {
          name: 'caida',
          check: () =>
            Promise.reject(
              new Error('connect ECONNREFUSED postgres://evals:secreto@db:5432/evals\n  at stack'),
            ),
        },
      ],
      () => performance.now(),
      30,
    );
    const report = await r.report();
    expect(report.ready).toBe(false);
    expect(report.checks[0]).toMatchObject({ name: 'lenta', ok: false, error: 'sin respuesta en 30 ms' });
    expect(report.checks[1]?.error).toBe('connect ECONNREFUSED postgres://***');
  });
});

describe('HTTP: probes, correlación y métricas', () => {
  it('/readyz 200/503 y público aunque la API exija claves', async () => {
    let up = true;
    const ctx = buildTestApp({
      readinessChecks: [
        { name: 'db', check: () => (up ? Promise.resolve() : Promise.reject(new Error('caída'))) },
      ],
    });
    const http = createHttpApp(ctx.services, {
      publicDir: 'public',
      logger: recordingLogger().logger,
      auth: { mode: 'api_key' },
    });
    expect((await request(http).get('/readyz')).status).toBe(200);
    up = false;
    const down = await request(http).get('/readyz');
    expect(down.status).toBe(503);
    expect(down.body.checks[0]).toMatchObject({ name: 'db', ok: false, error: 'caída' });
    up = true;
    ctx.services.readiness.startDraining();
    expect((await request(http).get('/readyz')).body).toMatchObject({ ready: false, draining: true });
    expect((await request(http).get('/healthz')).status).toBe(200); // liveness no cambia
  });

  it('X-Request-Id: respeta el válido, reemplaza el inválido; log de acceso con ruta como plantilla', async () => {
    const ctx = buildTestApp();
    const { logger, entries } = recordingLogger();
    const http = createHttpApp(ctx.services, { publicDir: 'public', logger });
    const run = await ctx.services.runSuite.execute('demo');

    const ok = await request(http).get(`/api/runs/${run.id}`).set('x-request-id', 'req-abc.123');
    expect(ok.headers['x-request-id']).toBe('req-abc.123');
    const bad = await request(http).get('/api/runs/nope').set('x-request-id', 'mal id con espacios <script>');
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    await request(http).get('/healthz');
    await request(http).get('/');

    const access = entries.filter((e) => e.msg === 'petición http');
    expect(access.map((e) => [e.level, e.ctx?.['route'], e.ctx?.['status']])).toEqual([
      ['info', '/api/runs/:id', 200],
      ['warn', '/api/runs/:id', 404],
    ]); // ni probes ni estáticos
    expect(access[0]?.ctx).toMatchObject({ requestId: 'req-abc.123', principal: 'dev', method: 'GET' });
    expect(typeof access[0]?.ctx?.['durationMs']).toBe('number');

    const metrics = ctx.metrics.events
      .filter((e) => e.type === 'httpRequest')
      .map((e) => e.data as { route: string });
    expect(metrics.map((m) => m.route)).toEqual(['/api/runs/:id', '/api/runs/:id', '/healthz', 'static']);
  });

  it('401 y rutas inexistentes no inflan la cardinalidad', async () => {
    const ctx = buildTestApp();
    const http = createHttpApp(ctx.services, {
      publicDir: 'public',
      logger: recordingLogger().logger,
      auth: { mode: 'api_key' },
    });
    await request(http).get('/api/runs/run_123');
    await request(http).get('/api/no/existe/777');
    const routes = ctx.metrics.events
      .filter((e) => e.type === 'httpRequest')
      .map((e) => (e.data as { route: string }).route);
    expect(routes).toEqual(['unauthenticated', 'unauthenticated']);
    const open = createHttpApp(buildTestApp().services, {
      publicDir: 'public',
      logger: recordingLogger().logger,
    });
    expect((await request(open).get('/api/no/existe/777')).status).toBe(404);
  });

  it('exporta http_server_request_duration (s) con atributos semánticos de OTel', async () => {
    const metrics = setupMetrics({ serviceName: 't', serviceVersion: '0' });
    metrics.recorder.httpRequest({
      method: 'POST',
      route: '/api/production/samples',
      status: 201,
      durationMs: 12,
    });
    const ctx = buildTestApp();
    const http = createHttpApp(ctx.services, {
      publicDir: 'public',
      logger: recordingLogger().logger,
      metricsHandler: metrics.handler,
    });
    const text = (await request(http).get('/metrics')).text;
    expect(text).toMatch(
      /http_server_request_duration_count\{[^}]*http_request_method="POST"[^}]*http_route="\/api\/production\/samples"[^}]*http_response_status_code="201"[^}]*\} 1/,
    );
    await metrics.shutdown();
  });
});

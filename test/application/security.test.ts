import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { FileApiKeyStore, FileAuditLog, nodeCrypto } from '../../src/infrastructure/security/security.js';
import { silentLogger } from '../../src/infrastructure/system/logger.js';
import { setupMetrics } from '../../src/infrastructure/telemetry/metrics.js';
import { ExitCode, runCli } from '../../src/presentation/cli/cli.js';
import { createHttpApp } from '../../src/presentation/http/app.js';
import { AccessControl } from '../../src/application/use-cases/access-control.js';
import { buildTestApp } from '../support/fixtures.js';

const clock = { now: () => new Date('2026-12-01T10:00:00Z') };

describe('AccessControl', () => {
  it('crea claves (solo guarda el hash), autentica, revoca y valida', async () => {
    const ctx = buildTestApp();
    const { key, record } = await ctx.services.access.createKey({
      name: 'ana',
      roles: ['reviewer', 'reviewer'],
    });
    expect(key).toMatch(/^ae_[a-z0-9]{8,}_[A-Za-z0-9_-]{40,}$/);
    expect(record).toMatchObject({ name: 'ana', roles: ['reviewer'] });
    expect(record).not.toHaveProperty('keyHash');

    expect(await ctx.services.access.authenticate(key)).toMatchObject({ name: 'ana', roles: ['reviewer'] });
    expect(await ctx.services.access.authenticate(`${key.slice(0, -1)}X`)).toBeNull();
    expect(await ctx.services.access.authenticate('basura')).toBeNull();

    await expect(ctx.services.access.createKey({ name: 'ana', roles: ['viewer'] })).rejects.toThrow(/activa/);
    await expect(ctx.services.access.createKey({ name: 'x', roles: ['root'] })).rejects.toThrow(
      /Roles inválidos: root/,
    );
    await expect(ctx.services.access.createKey({ name: 'x', roles: [] })).rejects.toThrow(/Roles inválidos/);
    await expect(ctx.services.access.createKey({ name: '<script>', roles: ['viewer'] })).rejects.toThrow(
      /Nombre/,
    );

    expect((await ctx.services.access.revoke(record.id)).revokedAt).toBeDefined();
    expect(await ctx.services.access.authenticate(key)).toBeNull();
    expect((await ctx.services.access.revoke(record.id)).revokedAt).toBeDefined(); // idempotente
    await expect(ctx.services.access.revoke('nope')).rejects.toThrow(/no existe/);
    // Revocada, el nombre queda libre para una clave nueva.
    await expect(ctx.services.access.createKey({ name: 'ana', roles: ['viewer'] })).resolves.toBeDefined();
  });

  it('archivos: las claves persisten sin texto plano y la bitácora detecta manipulación', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sec-'));
    const access = new AccessControl(new FileApiKeyStore(join(dir, 'keys.json')), nodeCrypto, clock);
    const { key } = await access.createKey({ name: 'ci', roles: ['ingest'] });
    const raw = await readFile(join(dir, 'keys.json'), 'utf8');
    expect(raw).not.toContain(key.split('_')[2]);
    expect(
      await new AccessControl(new FileApiKeyStore(join(dir, 'keys.json')), nodeCrypto, clock).authenticate(
        key,
      ),
    ).toMatchObject({ name: 'ci' });

    const log = new FileAuditLog(join(dir, 'audit', 'audit.jsonl'), clock, nodeCrypto);
    expect(await log.all()).toEqual([]);
    await Promise.all([
      log.append({ actor: 'a', action: 'run.start', outcome: 'ok' }),
      log.append({ actor: 'b', action: 'baseline.promote', outcome: 'ok', details: { force: true } }),
      log.append({ actor: 'c', action: 'review.label', outcome: 'ok' }),
    ]);
    const { AuditTrail } = await import('../../src/application/use-cases/access-control.js');
    const trail = new AuditTrail(log, nodeCrypto);
    expect((await log.all()).map((e) => e.seq)).toEqual([1, 2, 3]); // agregados concurrentes serializados
    expect(await trail.verify()).toEqual({ valid: true, checked: 3 });

    // Alguien edita el archivo para ocultar un `force`.
    const path = join(dir, 'audit', 'audit.jsonl');
    await writeFile(path, (await readFile(path, 'utf8')).replace('"force":true', '"force":false'));
    expect(await trail.verify()).toMatchObject({ valid: false, brokenAt: 2 });
  });
});

describe('API con claves (AUTH_MODE=api_key)', () => {
  const setup = async () => {
    const ctx = buildTestApp();
    let now = 0;
    const metrics = setupMetrics({ serviceName: 't', serviceVersion: '0' });
    const http = createHttpApp(ctx.services, {
      publicDir: 'public',
      logger: silentLogger,
      metricsHandler: metrics.handler,
      auth: { mode: 'api_key', ingestLimit: { capacity: 2, refillPerSec: 1 }, now: () => now },
    });
    const keys = {
      admin: (await ctx.services.access.createKey({ name: 'root', roles: ['admin'] })).key,
      viewer: (await ctx.services.access.createKey({ name: 'vera', roles: ['viewer'] })).key,
      reviewer: (await ctx.services.access.createKey({ name: 'ana', roles: ['reviewer'] })).key,
      ingest: (await ctx.services.access.createKey({ name: 'backend', roles: ['ingest'] })).key,
      operator: (await ctx.services.access.createKey({ name: 'oscar', roles: ['operator'] })).key,
    };
    const as = (key: string) => ({ authorization: `Bearer ${key}` });
    return { ctx, http, keys, as, advance: (ms: number) => (now += ms), metrics };
  };

  it('públicos solo healthz y config; el resto exige clave válida', async () => {
    const { http, keys, as, ctx } = await setup();
    expect((await request(http).get('/healthz')).status).toBe(200);
    expect((await request(http).get('/api/config')).body.authMode).toBe('api_key');
    const anon = await request(http).get('/api/runs');
    expect(anon.status).toBe(401);
    expect(anon.headers['www-authenticate']).toBe('Bearer');
    expect(
      (
        await request(http)
          .get('/api/runs')
          .set({ authorization: 'Bearer ae_nope0000_' + 'x'.repeat(43) })
      ).status,
    ).toBe(401);
    expect((await request(http).get('/api/runs').set(as(keys.viewer))).status).toBe(200);
    expect((await request(http).get('/metrics')).status).toBe(401);
    expect((await request(http).get('/metrics').set(as(keys.viewer))).status).toBe(200);
    expect((await request(http).get('/metrics').set(as(keys.ingest))).status).toBe(403);

    const me = await request(http).get('/api/me').set(as(keys.reviewer));
    expect(me.body).toMatchObject({
      name: 'ana',
      roles: ['reviewer'],
      permissions: ['read', 'review:label'],
    });
    // La clave inválida quedó auditada, con la ruta completa (el middleware va montado en /api).
    expect(
      ctx.auditLog.entries.find(
        (e) => e.action === 'access.denied' && e.details?.['reason'] === 'invalid_key',
      ),
    ).toMatchObject({ actor: 'anonymous', target: 'GET /api/runs', outcome: 'denied' });
  });

  it('cada acción exige su permiso; las denegaciones y las acciones sensibles se auditan', async () => {
    const { http, keys, as, ctx } = await setup();
    expect((await request(http).post('/api/suites/demo/runs').set(as(keys.viewer)).send({})).status).toBe(
      403,
    );
    const started = await request(http)
      .post('/api/suites/demo/runs')
      .set(as(keys.operator))
      .send({ variant: 'x' });
    expect(started.status).toBe(202);
    const runId = started.body.runId as string;
    for (let i = 0; i < 50; i++) {
      if ((await request(http).get(`/api/runs/${runId}`).set(as(keys.viewer))).body.status !== 'running')
        break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(
      (await request(http).post(`/api/runs/${runId}/baseline`).set(as(keys.operator)).send({})).status,
    ).toBe(403);
    expect(
      (await request(http).post(`/api/runs/${runId}/baseline`).set(as(keys.admin)).send({ force: true }))
        .status,
    ).toBe(200);
    expect((await request(http).get('/api/audit').set(as(keys.operator))).status).toBe(403);

    const audit = await request(http).get('/api/audit').set(as(keys.admin));
    expect(audit.body.verification).toMatchObject({ valid: true });
    const actions = (
      audit.body.entries as {
        action: string;
        actor: string;
        outcome: string;
        details?: Record<string, unknown>;
      }[]
    ).map((e) => [e.action, e.outcome, e.actor.split(':')[1]]);
    expect(actions).toContainEqual(['run.start', 'ok', 'oscar']);
    expect(actions).toContainEqual(['access.denied', 'denied', 'vera']);
    expect(actions).toContainEqual(['baseline.promote', 'ok', 'root']);
    const promote = ctx.auditLog.entries.find((e) => e.action === 'baseline.promote');
    expect(promote?.details).toMatchObject({ force: true, suite: 'demo' });
  });

  it('el revisor es la identidad de la clave, no lo que diga el cuerpo', async () => {
    const { http, keys, as, ctx } = await setup();
    const sample = await ctx.services.samples.evaluate({ suite: 'demo', input: 'hola', output: 'adiós' });
    const res = await request(http)
      .post(`/api/production/samples/${sample.id}/review`)
      .set(as(keys.reviewer))
      .send({ verdict: 'fail', reviewer: 'otra-persona' });
    expect(res.status).toBe(200);
    expect(res.body.review.reviewer).toBe('ana');
    expect(
      (
        await request(http)
          .post(`/api/production/samples/${sample.id}/review`)
          .set(as(keys.operator))
          .send({ verdict: 'pass' })
      ).status,
    ).toBe(403);
    expect((await request(http).post('/api/suites/demo/review/export').set(as(keys.reviewer))).status).toBe(
      403,
    );
    expect((await request(http).post('/api/suites/demo/review/export').set(as(keys.admin))).status).toBe(200);
    expect(ctx.auditLog.entries.map((e) => e.action)).toEqual(
      expect.arrayContaining(['review.label', 'calibration.export']),
    );
  });

  it('la ingesta solo acepta la clave de ingesta y tiene límite de tasa (429 + Retry-After)', async () => {
    const { http, keys, as, advance } = await setup();
    const sample = { suite: 'demo', input: 'hola', output: 'ok' };
    expect(
      (await request(http).post('/api/production/samples').set(as(keys.viewer)).send(sample)).status,
    ).toBe(403);
    expect(
      (await request(http).post('/api/production/samples').set(as(keys.ingest)).send(sample)).status,
    ).toBe(201);
    expect(
      (await request(http).post('/api/production/samples').set(as(keys.ingest)).send(sample)).status,
    ).toBe(201);
    const limited = await request(http).post('/api/production/samples').set(as(keys.ingest)).send(sample);
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
    // El límite es por clave: otra identidad no se ve afectada.
    expect(
      (await request(http).post('/api/production/samples').set(as(keys.admin)).send(sample)).status,
    ).toBe(201);
    advance(1000);
    expect(
      (await request(http).post('/api/production/samples').set(as(keys.ingest)).send(sample)).status,
    ).toBe(201);
  });
});

describe('CLI de claves y auditoría', () => {
  it('crea, lista y revoca claves; audita y verifica la cadena', async () => {
    const ctx = buildTestApp();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l), actor: 'cli:fran' };
    const cli = (...args: string[]) => runCli(args, ctx.services, io);

    expect(await cli('keys', 'create', '--name', 'ana', '--roles', 'reviewer,viewer')).toBe(ExitCode.ok);
    const key = out.at(-1) ?? '';
    expect(await ctx.services.access.authenticate(key)).toMatchObject({ name: 'ana' });
    expect(await cli('keys', 'list')).toBe(ExitCode.ok);
    expect(out.at(-1)).toMatch(/ana\s+reviewer,viewer/);
    const id = (await ctx.services.access.listKeys())[0]?.id ?? '';
    expect(await cli('keys', 'revoke', id)).toBe(ExitCode.ok);
    expect(await cli('keys', 'create', '--name', 'x', '--roles', 'root')).toBe(ExitCode.usage);
    expect(await cli('keys', 'create')).toBe(ExitCode.usage);
    expect(await cli('keys', 'otra')).toBe(ExitCode.usage);
    expect(await cli('keys', 'revoke')).toBe(ExitCode.usage);

    expect(await cli('audit', 'list', '--limit', '5')).toBe(ExitCode.ok);
    expect(out.join('\n')).toMatch(/key\.revoke\s+cli:fran/);
    expect(await cli('audit', 'verify')).toBe(ExitCode.ok);
    expect(out.at(-1)).toMatch(/íntegra \(2 entradas\)/);
    ctx.auditLog.entries[0] = { ...ctx.auditLog.entries[0]!, actor: 'otra' };
    expect(await cli('audit', 'verify')).toBe(ExitCode.regression);
    expect(await cli('audit', 'list', '--limit', '0')).toBe(ExitCode.usage);
    expect(await cli('audit')).toBe(ExitCode.usage);
  });

  it('la CLI audita promover baseline y etiquetar', async () => {
    const ctx = buildTestApp();
    const io = { out: () => undefined, err: () => undefined, actor: 'cli:fran' };
    const run = await ctx.services.runSuite.execute('demo');
    expect(await runCli(['baseline', run.id, '--force'], ctx.services, io)).toBe(ExitCode.ok);
    const sample = await ctx.services.samples.evaluate({ suite: 'demo', input: 'hola', output: 'x' });
    expect(await runCli(['review', 'label', sample.id, 'pass', '--reviewer', 'fran'], ctx.services, io)).toBe(
      ExitCode.ok,
    );
    expect(await runCli(['review', 'export', 'demo'], ctx.services, io)).toBe(ExitCode.ok);
    expect(ctx.auditLog.entries.map((e) => [e.action, e.actor])).toEqual([
      ['baseline.promote', 'cli:fran'],
      ['review.label', 'cli:fran'],
      ['calibration.export', 'cli:fran'],
    ]);
    expect(ctx.auditLog.entries[0]?.details).toMatchObject({ force: true });
  });
});

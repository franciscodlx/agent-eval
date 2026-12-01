import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/infrastructure/system/logger.js';
import { ExitCode, runCli } from '../../src/presentation/cli/cli.js';
import { createHttpApp } from '../../src/presentation/http/app.js';
import { FixedJudge, buildTestApp } from '../support/fixtures.js';

/** Envía muestras con el juez fijo en `score` (0.2 → reprobada, 0.77 → dudosa, 1 → aprobada). */
const feed = async (ctx: ReturnType<typeof buildTestApp>, judge: FixedJudge, score: number, n: number) => {
  Object.assign(judge, { score });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const s = await ctx.services.samples.evaluate({
      suite: 'demo',
      input: `pregunta ${score} ${i}`,
      output: `respuesta ${i}`,
      toolCalls: [{ name: 'get_order_status', input: { order_id: 'ORD-1' } }],
    });
    ids.push(s.id);
  }
  return ids;
};

const setup = () => {
  const judge = new FixedJudge(1);
  return { judge, ctx: buildTestApp({ judge }) };
};

describe('ReviewProduction', () => {
  it('cola priorizada → etiquetado → estadísticas → métricas', async () => {
    const { judge, ctx } = setup();
    const failed = await feed(ctx, judge, 0.2, 2);
    const borderline = await feed(ctx, judge, 0.77, 1);
    await feed(ctx, judge, 1, 10);

    const queue = await ctx.services.review.queue('demo');
    expect(queue.slice(0, 3).map((q) => q.reason)).toEqual(['auto_fail', 'auto_fail', 'borderline']);
    expect(queue.slice(3).every((q) => q.reason === 'audit')).toBe(true);
    expect(queue[2]?.sample.id).toBe(borderline[0]);

    const [f1 = '', f2 = ''] = failed;
    await ctx.services.review.review({ sampleId: f1, verdict: 'fail', reviewer: ' ana ', note: 'inventa' });
    const corrected = await ctx.services.review.review({ sampleId: f2, verdict: 'pass', reviewer: 'luis' });
    expect(corrected.review).toMatchObject({ verdict: 'pass', reviewer: 'luis', reason: 'auto_fail' });

    const stats = await ctx.services.review.stats('demo');
    expect(stats.reviewed).toBe(2);
    expect(stats.agreement).toMatchObject({ trueFail: 1, falseFail: 1 });
    expect(stats.pending).toBe(queue.length - 2);
    expect(ctx.metrics.events.filter((e) => e.type === 'sampleReviewed').map((e) => e.data)).toEqual([
      { suite: 'demo', reason: 'auto_fail', agrees: true },
      { suite: 'demo', reason: 'auto_fail', agrees: false },
    ]);
  });

  it('una corrección conserva el motivo original; una muestra fuera de la cola queda como manual', async () => {
    const { judge, ctx } = setup();
    const ids = await feed(ctx, judge, 1, 12);
    const queued = new Set((await ctx.services.review.queue('demo', 50)).map((q) => q.sample.id));
    const audited = ids.find((id) => queued.has(id)) ?? '';
    const outside = ids.find((id) => !queued.has(id)) ?? '';

    await ctx.services.review.review({ sampleId: audited, verdict: 'pass', reviewer: 'ana' });
    const fixed = await ctx.services.review.review({ sampleId: audited, verdict: 'fail', reviewer: 'ana' });
    expect(fixed.review?.reason).toBe('audit');
    expect(
      (await ctx.services.review.review({ sampleId: outside, verdict: 'pass', reviewer: 'ana' })).review,
    ).toMatchObject({ reason: 'manual' });

    await expect(
      ctx.services.review.review({ sampleId: 'nope', verdict: 'pass', reviewer: 'ana' }),
    ).rejects.toThrow(/no existe/);
    await expect(
      ctx.services.review.review({ sampleId: audited, verdict: 'pass', reviewer: '  ' }),
    ).rejects.toThrow(/reviewer/);
  });

  it('exporta lo revisado al set de calibración (idempotente) y la calibración lo usa', async () => {
    const { judge, ctx } = setup();
    const [bad = ''] = await feed(ctx, judge, 0.2, 1);
    const [good = ''] = await feed(ctx, judge, 1, 1);
    await ctx.services.review.review({ sampleId: bad, verdict: 'fail', reviewer: 'ana', note: 'mal' });
    await ctx.services.review.review({ sampleId: good, verdict: 'pass', reviewer: 'ana' });

    const first = await ctx.services.review.exportToCalibration('demo');
    expect(first).toMatchObject({ added: 2, alreadyExported: 0 });
    expect(first.ids).toContain(`rev-${bad}`);
    expect(await ctx.services.review.exportToCalibration('demo')).toMatchObject({
      added: 0,
      alreadyExported: 2,
    });

    const examples = await ctx.suites.loadCalibration(await ctx.suites.get('demo'));
    expect(examples.find((e) => e.id === `rev-${bad}`)).toMatchObject({
      humanPass: false,
      note: '[ana · auto_fail] mal',
      toolCalls: [{ name: 'get_order_status' }],
    });
    Object.assign(judge, { score: 1 });
    expect((await ctx.services.calibrateJudge.execute('demo')).examples).toBe(6);
  });
});

describe('API y CLI de revisión', () => {
  it('HTTP: cola, etiquetado validado, stats y exportación', async () => {
    const { judge, ctx } = setup();
    const [id = ''] = await feed(ctx, judge, 0.2, 1);
    const http = createHttpApp(ctx.services, { publicDir: 'public', logger: silentLogger });

    const queue = await request(http).get('/api/suites/demo/review/queue?limit=5');
    expect(queue.body[0]).toMatchObject({ reason: 'auto_fail', sample: { id } });
    expect((await request(http).get('/api/suites/demo/review/queue?reason=audit')).body).toEqual([]);
    expect((await request(http).get('/api/suites/demo/review/queue?reason=otro')).status).toBe(400);

    const bad = await request(http).post(`/api/production/samples/${id}/review`).send({ verdict: 'meh' });
    expect(bad.status).toBe(400);
    const ok = await request(http)
      .post(`/api/production/samples/${id}/review`)
      .send({ verdict: 'fail', reviewer: 'ana', note: 'dato inventado' });
    expect(ok.status).toBe(200);
    expect(ok.body.review).toMatchObject({ verdict: 'fail', reason: 'auto_fail' });
    expect(
      (await request(http).post('/api/production/samples/nope/review').send(ok.body.review)).status,
    ).toBe(400);
    expect(
      (
        await request(http)
          .post('/api/production/samples/nope/review')
          .send({ verdict: 'pass', reviewer: 'a' })
      ).status,
    ).toBe(404);

    expect((await request(http).get('/api/suites/demo/review/stats')).body).toMatchObject({ reviewed: 1 });
    expect((await request(http).post('/api/suites/demo/review/export')).body).toMatchObject({ added: 1 });
    expect((await request(http).get('/api/suites/nope/review/queue')).status).toBe(404);
  });

  it('CLI: queue, label, stats (exit 1 si hay fugas) y export', async () => {
    const { judge, ctx } = setup();
    const [failedId = ''] = await feed(ctx, judge, 0.2, 1);
    await feed(ctx, judge, 1, 12);
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    const cli = (...args: string[]) => runCli(args, ctx.services, io);

    expect(await cli('review', 'queue', 'demo', '--limit', '3')).toBe(ExitCode.ok);
    expect(out.join('\n')).toMatch(/\[reprobada\]/);
    expect(await cli('review', 'label', failedId, 'fail', '--reviewer', 'ana')).toBe(ExitCode.ok);
    expect(out.at(-1)).toContain('etiquetada fail');

    // Dos auditorías reprobadas por humanos: fugas 100% > 20% → exit 1.
    const audits = (await ctx.services.review.queue('demo', 50)).filter((q) => q.reason === 'audit');
    for (const q of audits.slice(0, 2)) {
      expect(await cli('review', 'label', q.sample.id, 'fail', '--reviewer', 'ana', '--note', 'x')).toBe(
        ExitCode.ok,
      );
    }
    expect(out.at(-1)).toContain('discrepa');
    expect(await cli('review', 'stats', 'demo')).toBe(ExitCode.regression);
    expect(out.join('\n')).toMatch(/fugas \(auditoría aleatoria\): 2\/2/);
    expect(await cli('review', 'export', 'demo')).toBe(ExitCode.ok);
    expect(out.at(-1)).toMatch(/3 ejemplo\(s\) agregados/);

    expect(await cli('review', 'label', failedId, 'tal-vez', '--reviewer', 'a')).toBe(ExitCode.usage);
    expect(await cli('review', 'label', failedId, 'pass')).toBe(ExitCode.usage);
    expect(await cli('review', 'queue')).toBe(ExitCode.usage);
    expect(await cli('review', 'otra', 'demo')).toBe(ExitCode.usage);
    expect(await cli('review', 'queue', 'demo', '--limit', '0')).toBe(ExitCode.usage);
    expect(await cli('review', 'queue', 'demo', '--reason', 'otro')).toBe(ExitCode.usage);
    expect(await cli('review', 'queue', 'demo', '--reason', 'audit')).toBe(ExitCode.ok);
    expect(out.at(-1)).not.toMatch(/\[reprobada\]/);
  });
});

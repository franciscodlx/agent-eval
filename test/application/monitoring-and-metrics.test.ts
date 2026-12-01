import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/infrastructure/system/logger.js';
import { setupMetrics } from '../../src/infrastructure/telemetry/metrics.js';
import { ExitCode, runCli } from '../../src/presentation/cli/cli.js';
import { createHttpApp } from '../../src/presentation/http/app.js';
import { FixedJudge, buildTestApp } from '../support/fixtures.js';

const feed = async (ctx: ReturnType<typeof buildTestApp>, outputs: string[]) => {
  for (const output of outputs) await ctx.services.samples.evaluate({ suite: 'demo', input: 'hola', output });
};
// El juez fijo aprueba todo; `contains` sin expectativas queda skipped. El fallo lo pone el juez.
const good = (n: number) => Array.from({ length: n }, () => 'bien');

describe('MonitorProduction', () => {
  it('pasa de datos insuficientes a ok y emite la métrica de estado', async () => {
    const ctx = buildTestApp();
    expect((await ctx.services.monitor.health('demo')).status).toBe('insufficient_data');
    await feed(ctx, good(12));
    const health = await ctx.services.monitor.health('demo');
    expect(health.status).toBe('ok');
    expect(ctx.metrics.events.filter((e) => e.type === 'productionHealth').at(-1)?.data).toEqual({
      suite: 'demo',
      status: 'ok',
    });
    expect(ctx.metrics.events.filter((e) => e.type === 'onlineSampleEvaluated')).toHaveLength(12);
  });

  it('alerta cuando la calidad cae en la ventana reciente', async () => {
    const judge = new FixedJudge(1);
    const ctx = buildTestApp({ judge });
    await feed(ctx, good(10));
    Object.assign(judge, { score: 0.2 });
    await feed(ctx, good(10));
    const health = await ctx.services.monitor.health('demo');
    expect(health.status).toBe('alert');
    expect(health.previous?.passRate).toBe(1);
    expect(health.current.passRate).toBe(0);

    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: () => undefined };
    expect(await runCli(['monitor', 'demo'], ctx.services, io)).toBe(ExitCode.regression);
    expect(out.join('\n')).toContain('pass_rate_drop');
    expect(await runCli(['monitor'], buildTestApp().services, io)).toBe(ExitCode.ok);
  });
});

describe('métricas de corridas', () => {
  it('RunSuite registra cada ejecución y el pass rate final', async () => {
    const ctx = buildTestApp();
    await ctx.services.runSuite.execute('demo', { trials: 2 });
    const attempts = ctx.metrics.events.filter((e) => e.type === 'attemptFinished');
    expect(attempts).toHaveLength(6);
    expect(attempts.map((e) => (e.data as { result: string }).result)).toContain('error');
    expect(ctx.metrics.events.find((e) => e.type === 'runFinished')?.data).toMatchObject({
      suite: 'demo',
      mode: 'offline',
    });
  });

  it('tendencias por corrida, de la más antigua a la más reciente y por modo', async () => {
    const ctx = buildTestApp();
    const first = await ctx.services.runSuite.execute('demo');
    const second = await ctx.services.runSuite.execute('demo');
    const trends = await ctx.services.queries.trends('demo', 'offline');
    expect(trends.map((p) => p.runId)).toEqual([first.id, second.id]);
    expect(trends[0]?.scorers).toHaveProperty('quality', 1);
    expect(await ctx.services.queries.trends('demo', 'live')).toEqual([]);
    await expect(ctx.services.queries.trends('nope', 'offline')).rejects.toThrow(/no existe/);
  });
});

describe('exposición Prometheus y API de monitoreo', () => {
  it('/metrics publica contadores, histogramas y gauges; la API expone salud y tendencias', async () => {
    const metrics = setupMetrics({ serviceName: 'agent-evals-test', serviceVersion: '0.0.0' });
    const ctx = buildTestApp();
    const http = createHttpApp(ctx.services, {
      publicDir: 'public',
      logger: silentLogger,
      metricsHandler: metrics.handler,
    });
    metrics.recorder.attemptFinished({
      suite: 'demo',
      mode: 'offline',
      result: 'pass',
      latencyMs: 120,
      costUsd: 0.01,
      toolCalls: 2,
      scores: [{ scorer: 'quality', value: 0.9, passed: true, reason: '' }],
    });
    metrics.recorder.runFinished({ suite: 'demo', mode: 'offline', passRate: 0.95 });
    metrics.recorder.onlineSampleEvaluated({ suite: 'demo', passed: false, scores: [] });
    metrics.recorder.productionHealth({ suite: 'demo', status: 'alert' });
    metrics.recorder.sampleReviewed({ suite: 'demo', reason: 'audit', agrees: false });

    const res = await request(http).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/agent_evals_case_attempts_total\{[^}]*result="pass"[^}]*\} 1/);
    expect(res.text).toMatch(/agent_evals_case_tool_calls_sum\{[^}]*\} 2/);
    expect(res.text).toMatch(/agent_evals_score_bucket\{[^}]*scorer="quality"/);
    expect(res.text).toMatch(/agent_evals_run_pass_rate\{[^}]*\} 0\.95/);
    expect(res.text).toMatch(/agent_evals_online_samples_total\{[^}]*result="fail"/);
    expect(res.text).toMatch(/agent_evals_production_health\{suite="demo"[^}]*\} 1/);
    expect(res.text).toMatch(
      /agent_evals_review_verdicts_total\{[^}]*reason="audit"[^}]*agreement="disagree"/,
    );
    await metrics.shutdown();

    await feed(ctx, good(6));
    const health = await request(http).get('/api/production/health?suite=demo');
    expect(health.body[0]).toMatchObject({ suite: 'demo', status: 'ok' });
    expect((await request(http).get('/api/production/health')).body).toHaveLength(1);
    expect((await request(http).get('/api/suites/demo/trends?mode=live')).body).toEqual([]);
    expect((await request(http).get('/api/suites/nope/trends')).status).toBe(404);
  });
});

import type Anthropic from '@anthropic-ai/sdk';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ClaudePerturber, RuleBasedPerturber } from '../../src/infrastructure/robustness/perturbers.js';
import { silentLogger } from '../../src/infrastructure/system/logger.js';
import { ExitCode, runCli } from '../../src/presentation/cli/cli.js';
import { createHttpApp } from '../../src/presentation/http/app.js';
import { renderRobustnessMarkdown } from '../../src/presentation/reporters/robustness.js';
import { buildTestApp } from '../support/fixtures.js';

describe('RunRobustness', () => {
  it('corre originales + variantes en una corrida de robustez y registra la métrica', async () => {
    const ctx = buildTestApp();
    const started = await ctx.services.robustness.start({
      suite: 'demo',
      kinds: ['casing', 'noise'],
      tags: ['safety'],
    });
    const report = await started.report;
    const run = await ctx.runs.findById(started.runId);
    expect(run?.context.purpose).toBe('robustness');
    expect(run?.results.map((r) => r.caseId).sort()).toEqual(['c2', 'c2~casing', 'c2~noise']);
    // El agente falso responde por input exacto: cualquier variante lo rompe (fragilidad detectada).
    expect(report).toMatchObject({ originals: 1, evaluated: 2, robust: 0, verdict: 'fail' });
    expect(ctx.metrics.events.filter((e) => e.type === 'robustnessMeasured')).toHaveLength(2);
    expect(renderRobustnessMarkdown(report)).toMatch(/Casos frágiles/);

    // Una corrida de robustez nunca puede ser baseline (ni con force).
    await expect(ctx.services.promoteBaseline.execute(started.runId, { force: true })).rejects.toThrow(
      /robustez no puede ser baseline/,
    );
    expect((await ctx.services.robustness.report(started.runId)).rate).toBe(0);
  });

  it('valida selección y tipo de corrida', async () => {
    const ctx = buildTestApp();
    await expect(ctx.services.robustness.start({ suite: 'demo', kinds: [] })).rejects.toThrow(/al menos una/);
    await expect(ctx.services.robustness.start({ suite: 'demo', tags: ['nada'] })).rejects.toThrow(
      /No hay casos/,
    );
    const normal = await ctx.services.runSuite.execute('demo');
    await expect(ctx.services.robustness.report(normal.id)).rejects.toThrow(/no es una prueba de robustez/);
    await expect(ctx.services.robustness.report('nope')).rejects.toThrow(/no existe/);
  });

  it('ClaudePerturber parafrasea con Claude y usa reglas para el resto o si declina', async () => {
    const calls: { messages: { content: string }[] }[] = [];
    const reply = { text: 'Me podrían decir por dónde viene mi orden ORD-1002', stop: 'end_turn' };
    const client = {
      beta: {
        messages: {
          create: (p: (typeof calls)[number]) => {
            calls.push(p);
            return Promise.resolve({
              stop_reason: reply.stop,
              content: [{ type: 'text', text: reply.text }],
            });
          },
        },
      },
    } as unknown as Anthropic;
    const perturber = new ClaudePerturber(client, 'claude-opus-5-5', 'low');
    expect(await perturber.perturb('¿Dónde está ORD-1002?', 'paraphrase', 1)).toBe(reply.text);
    expect(calls[0]?.messages[0]?.content).toContain('<message>');
    expect(await perturber.perturb('hola', 'casing', 1)).toBe('HOLA');
    expect(calls).toHaveLength(1);
    reply.stop = 'refusal';
    expect(await perturber.perturb('Quiero mi pedido', 'paraphrase', 1)).toBe(
      await new RuleBasedPerturber().perturb('Quiero mi pedido', 'paraphrase', 1),
    );
  });
});

describe('API y CLI de robustez', () => {
  it('HTTP: lanza (202), reporte por corrida y validación', async () => {
    const ctx = buildTestApp();
    const http = createHttpApp(ctx.services, { publicDir: 'public', logger: silentLogger });
    const res = await request(http)
      .post('/api/suites/demo/robustness')
      .send({ kinds: ['casing'] });
    expect(res.status).toBe(202);
    let report = await request(http).get(`/api/runs/${res.body.runId as string}/robustness`);
    for (let i = 0; i < 50 && report.status === 409; i++) {
      await new Promise((r) => setTimeout(r, 20));
      report = await request(http).get(`/api/runs/${res.body.runId as string}/robustness`);
    }
    expect(report.status).toBe(200);
    expect(report.body.kinds[0].kind).toBe('casing');
    expect(
      (
        await request(http)
          .post('/api/suites/demo/robustness')
          .send({ kinds: ['otra'] })
      ).status,
    ).toBe(400);
    expect((await request(http).get('/api/runs/nope/robustness')).status).toBe(404);
  });

  it('CLI: exit 1 si es frágil, validación de perturbaciones', async () => {
    const ctx = buildTestApp();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    expect(await runCli(['robustness', 'demo', '--kinds', 'noise'], ctx.services, io)).toBe(
      ExitCode.regression,
    );
    expect(out.join('\n')).toMatch(/saludos y relleno/);
    expect(out.join('\n')).toMatch(/FAIL \(frágil\)/);
    expect(await runCli(['robustness', 'demo', '--kinds', 'magia'], ctx.services, io)).toBe(ExitCode.usage);
    expect(await runCli(['robustness'], ctx.services, io)).toBe(ExitCode.usage);
  });
});

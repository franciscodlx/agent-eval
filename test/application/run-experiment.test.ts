import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { PairwiseJudge, PairwiseRequest } from '../../src/application/ports/judge.js';
import { HeuristicPairwiseJudge } from '../../src/infrastructure/judges/pairwise-judges.js';
import { silentLogger } from '../../src/infrastructure/system/logger.js';
import { ExitCode, runCli } from '../../src/presentation/cli/cli.js';
import { createHttpApp } from '../../src/presentation/http/app.js';
import { renderExperimentMarkdown } from '../../src/presentation/reporters/experiment.js';
import { buildTestApp, caseResult, completedRun, output } from '../support/fixtures.js';

/** Juez con sesgo de posición puro: siempre prefiere la primera respuesta. */
class FirstBiasedJudge implements PairwiseJudge {
  readonly model = 'sesgado';
  calls = 0;
  compare(_r: PairwiseRequest) {
    this.calls++;
    return Promise.resolve({ preferred: 'first' as const, reasoning: 'la primera', costUsd: 0.001 });
  }
}

const rows = (n: number, passed: (i: number) => boolean) =>
  Array.from({ length: n }, (_, i) =>
    caseResult(`c${i}`, passed(i), {
      input: 'estado ORD-1',
      output: output(passed(i) ? 'Está en camino' : 'no sé'),
    }),
  );

describe('RunExperiment', () => {
  it('A/A: misma configuración → sin diferencia; registra la métrica', async () => {
    const ctx = buildTestApp();
    const exp = await ctx.services.experiments.execute({ suite: 'demo', a: {}, b: {} });
    expect(exp.status).toBe('completed');
    expect(exp.a.runId).not.toBe(exp.b.runId);
    expect(exp.a.label).toBe('A · stable');
    expect(exp.analysis?.verdict).toBe('insufficient_data'); // 3 casos < 5
    expect(exp.analysis?.passRate.onlyAPassed).toBe(0);
    expect(ctx.metrics.events.find((e) => e.type === 'experimentFinished')?.data).toEqual({
      suite: 'demo',
      verdict: 'insufficient_data',
    });
    expect((await ctx.services.experiments.list({ suite: 'demo' }))[0]?.id).toBe(exp.id);
    expect((await ctx.services.experiments.get(exp.id)).status).toBe('completed');
    await expect(ctx.services.experiments.get('nope')).rejects.toThrow(/no existe/);
  });

  it('compara corridas existentes y el juez por pares neutraliza el sesgo de posición', async () => {
    const judge = new FirstBiasedJudge();
    const ctx = buildTestApp({ pairwiseJudge: judge });
    await ctx.runs.save(
      completedRun(
        'runA',
        rows(8, () => true),
      ),
    );
    await ctx.runs.save(
      completedRun(
        'runB',
        rows(8, (i) => i < 2),
      ),
    );

    const exp = await ctx.services.experiments.fromRuns('runA', 'runB', { pairwise: true });
    expect(exp.analysis?.verdict).toBe('b_worse');
    expect(judge.calls).toBe(16); // 8 pares × 2 órdenes
    // Siempre elige la primera → con el orden intercambiado se contradice: inconsistente, no victoria.
    expect(exp.pairwise).toMatchObject({ judged: 8, inconsistent: 8, aWins: 0, bWins: 0, bWinRate: null });
    expect(exp.pairwise?.costUsd).toBeCloseTo(0.016, 6);
    expect(renderExperimentMarkdown(exp)).toMatch(/Veredicto: B ES PEOR/);

    await expect(ctx.services.experiments.fromRuns('runA', 'nope')).rejects.toThrow(/no existe/);
    await ctx.runs.save(
      completedRun(
        'runL',
        rows(8, () => true),
        'live',
      ),
    );
    await expect(ctx.services.experiments.fromRuns('runA', 'runL')).rejects.toThrow(/offline con live/);
  });

  it('el juez heurístico prefiere la respuesta más cercana a la referencia; sin referencia empata', async () => {
    const j = new HeuristicPairwiseJudge();
    const good = { output: 'Tu pedido está en camino y llega en 2 días', toolCalls: [] };
    const bad = { output: 'No sé', toolCalls: [] };
    const base = { rubric: 'r', input: 'i', expected: 'El pedido está en camino, llega en 2 días' };
    expect((await j.compare({ ...base, first: good, second: bad })).preferred).toBe('first');
    expect((await j.compare({ ...base, first: bad, second: good })).preferred).toBe('second');
    expect((await j.compare({ rubric: 'r', input: 'i', first: good, second: bad })).preferred).toBe('tie');
  });

  it('un error del juez por pares no tumba el experimento', async () => {
    const failing: PairwiseJudge = { model: 'roto', compare: () => Promise.reject(new Error('timeout')) };
    const ctx = buildTestApp({ pairwiseJudge: failing });
    await ctx.runs.save(
      completedRun(
        'runA',
        rows(5, () => true),
      ),
    );
    await ctx.runs.save(
      completedRun(
        'runB',
        rows(5, () => true),
      ),
    );
    const exp = await ctx.services.experiments.fromRuns('runA', 'runB', { pairwise: true });
    expect(exp.pairwise?.ties).toBe(5);
    expect(exp.pairwise?.cases[0]?.reasoning).toMatch(/error del juez: timeout/);
  });
});

describe('API y CLI de experimentos', () => {
  it('HTTP: lanza (202), consulta, compara corridas, valida y lista', async () => {
    const ctx = buildTestApp();
    const http = createHttpApp(ctx.services, { publicDir: 'public', logger: silentLogger });

    const started = await request(http)
      .post('/api/suites/demo/experiments')
      .send({ b: { variant: 'x' }, pairwise: true });
    expect(started.status).toBe(202);
    const id = started.body.experimentId as string;
    let exp = (await request(http).get(`/api/experiments/${id}`)).body;
    for (let i = 0; i < 50 && exp.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      exp = (await request(http).get(`/api/experiments/${id}`)).body;
    }
    expect(exp).toMatchObject({ status: 'completed', b: { variant: 'x', label: 'B · x' } });
    expect(exp.pairwise.judgeModel).toBe('heuristic-offline');

    await ctx.runs.save(
      completedRun(
        'runA',
        rows(6, () => true),
      ),
    );
    await ctx.runs.save(
      completedRun(
        'runB',
        rows(6, () => false),
      ),
    );
    const cmp = await request(http).post('/api/experiments/compare').send({ runA: 'runA', runB: 'runB' });
    expect(cmp.status).toBe(201);
    expect(cmp.body.analysis.verdict).toBe('b_worse');

    expect((await request(http).get('/api/experiments?suite=demo')).body).toHaveLength(2);
    expect((await request(http).get('/api/experiments/nope')).status).toBe(404);
    expect((await request(http).post('/api/suites/demo/experiments').send({ trials: 0 })).status).toBe(400);
    expect((await request(http).post('/api/suites/nope/experiments').send({})).status).toBe(404);
    expect((await request(http).post('/api/experiments/compare').send({ runA: 'runA' })).status).toBe(400);
  });

  it('CLI: experimento (exit 0), --runs con B peor (exit 1), reportes y errores de uso', async () => {
    const ctx = buildTestApp();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    const cli = (...args: string[]) => runCli(args, ctx.services, io);

    expect(await cli('experiment', 'demo', '--b', 'otra', '--trials', '2')).toBe(ExitCode.ok);
    expect(out.join('\n')).toMatch(/VEREDICTO: .*DATOS INSUFICIENTES/);

    await ctx.runs.save(
      completedRun(
        'runA',
        rows(6, () => true),
      ),
    );
    await ctx.runs.save(
      completedRun(
        'runB',
        rows(6, () => false),
      ),
    );
    const dir = (await import('node:fs/promises')).mkdtemp(
      (await import('node:path')).join((await import('node:os')).tmpdir(), 'exp-'),
    );
    const md = `${await dir}/exp.md`;
    expect(await cli('experiment', '--runs', 'runA', 'runB', '--report-md', md, '--json', `${md}.json`)).toBe(
      ExitCode.regression,
    );
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(md, 'utf8')).toMatch(/\| Pass rate \| 100\.0% \| 0\.0%/);
    expect(JSON.parse(await readFile(`${md}.json`, 'utf8')).analysis.verdict).toBe('b_worse');

    expect(await cli('experiment', 'demo')).toBe(ExitCode.usage);
    expect(await cli('experiment')).toBe(ExitCode.usage);
    expect(await cli('experiment', '--runs', 'runA')).toBe(ExitCode.usage);
    expect(await cli('experiment', 'demo', '--b', 'x', '--trials', 'dos')).toBe(ExitCode.usage);
  });
});

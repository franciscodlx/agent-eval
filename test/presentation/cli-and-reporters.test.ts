import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareRuns } from '../../src/domain/regression/compare.js';
import { ExitCode, runCli } from '../../src/presentation/cli/cli.js';
import { renderJUnit } from '../../src/presentation/reporters/junit.js';
import { renderMarkdown } from '../../src/presentation/reporters/markdown.js';
import { type FakeAgent, buildTestApp, caseResult, completedRun, output } from '../support/fixtures.js';

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};

describe('CLI', () => {
  it('run sin regresión devuelve 0, escribe reportes y promueve con --promote', async () => {
    const { services, baselines } = buildTestApp({
      cases: [{ id: 'c1', input: 'estado ORD-1', expectedTools: ['get_order_status'] }],
    });
    const dir = await mkdtemp(join(tmpdir(), 'cli-'));
    const t = io();
    const code = await runCli(
      [
        'run',
        'demo',
        '--promote',
        '--report-md',
        join(dir, 'r.md'),
        '--junit',
        join(dir, 'j.xml'),
        '--json',
        join(dir, 'r.json'),
      ],
      services,
      t.io,
    );
    expect(code).toBe(ExitCode.ok);
    expect(t.out.join('\n')).toContain('VEREDICTO: PASS');
    expect(await readFile(join(dir, 'r.md'), 'utf8')).toContain('sin regresiones');
    expect(await readFile(join(dir, 'j.xml'), 'utf8')).toContain('<testcase');
    expect(JSON.parse(await readFile(join(dir, 'r.json'), 'utf8'))).toHaveProperty('report.verdict', 'pass');
    expect(await baselines.get('demo', 'offline')).not.toBeNull();
  });

  it('una regresión contra el baseline devuelve 1 (bloquea el CI) salvo con --no-gate', async () => {
    const cases = [{ id: 'c1', input: 'estado ORD-1', expectedTools: ['get_order_status'] }];
    const good = buildTestApp({ cases });
    const first = await good.services.runSuite.execute('demo');
    await good.services.promoteBaseline.execute(first.id);

    // Mismo almacenamiento, agente que deja de llamar la herramienta.
    (good.agent as FakeAgent).calls = 0;
    Object.assign(good.agent, { invoke: () => Promise.resolve(output('Está en camino')) });
    expect(await runCli(['run', 'demo'], good.services, io().io)).toBe(ExitCode.regression);
    expect(await runCli(['run', 'demo', '--no-gate'], good.services, io().io)).toBe(ExitCode.ok);
  });

  it('comandos auxiliares y errores de uso', async () => {
    const { services } = buildTestApp();
    const run = await services.runSuite.execute('demo');
    const t = io();
    expect(await runCli(['suites'], services, t.io)).toBe(ExitCode.ok);
    expect(await runCli(['list'], services, t.io)).toBe(ExitCode.ok);
    expect(await runCli(['compare', run.id], services, t.io)).toBe(ExitCode.ok);
    expect(await runCli(['baseline', run.id], services, t.io)).toBe(ExitCode.ok);
    expect(await runCli(['help'], services, t.io)).toBe(ExitCode.ok);
    expect(await runCli(['run'], services, t.io)).toBe(ExitCode.usage);
    expect(await runCli(['compare'], services, t.io)).toBe(ExitCode.usage);
    expect(await runCli(['baseline'], services, t.io)).toBe(ExitCode.usage);
    expect(await runCli(['rarito'], services, t.io)).toBe(ExitCode.usage);
    expect(await runCli(['run', 'nope'], services, t.io)).toBe(ExitCode.usage);
    expect(t.out.join('\n')).toContain(run.id);
  });
});

describe('CLI: calibración y repeticiones', () => {
  it('calibrate devuelve 1 si el juez no está calibrado y escribe reportes', async () => {
    const { services } = buildTestApp();
    const dir = await mkdtemp(join(tmpdir(), 'cal-'));
    const t = io();
    const code = await runCli(
      ['calibrate', 'demo', '--report-md', join(dir, 'c.md'), '--json', join(dir, 'c.json')],
      services,
      t.io,
    );
    expect(code).toBe(ExitCode.regression);
    expect(t.out.join('\n')).toContain('JUEZ NO CALIBRADO');
    const md = await readFile(join(dir, 'c.md'), 'utf8');
    expect(md).toContain('Calibración del juez');
    expect(md).toContain('`k3`');
    expect(JSON.parse(await readFile(join(dir, 'c.json'), 'utf8'))).toHaveProperty('verdict', 'fail');
    expect(await runCli(['calibrate'], services, t.io)).toBe(ExitCode.usage);
  });

  it('run --trials muestra repeticiones; baseline --force acepta una regresión', async () => {
    const { services } = buildTestApp({
      cases: [{ id: 'c1', input: 'estado ORD-1', expectedTools: ['get_order_status'] }],
    });
    const t = io();
    expect(await runCli(['run', 'demo', '--trials', '2', '--promote'], services, t.io)).toBe(ExitCode.ok);
    expect(t.out.join('\n')).toContain('2 repeticiones por caso');
    expect(await runCli(['run', 'demo', '--trials', 'x'], services, t.io)).toBe(ExitCode.usage);

    const broken = buildTestApp();
    const ok = await broken.services.runSuite.execute('demo');
    await broken.services.promoteBaseline.execute(ok.id);
    Object.assign(broken.agent, { invoke: () => Promise.reject(new Error('caído')) });
    const failing = await broken.services.runSuite.execute('demo');
    expect(await runCli(['baseline', failing.id], broken.services, t.io)).toBe(ExitCode.usage);
    expect(await runCli(['baseline', failing.id, '--force'], broken.services, t.io)).toBe(ExitCode.ok);
  });
});

describe('reportes', () => {
  const baseline = completedRun('base', [caseResult('a', true), caseResult('b', true)]);
  const candidate = completedRun('cand', [
    caseResult('a', true),
    caseResult('b', false, {
      scores: [{ scorer: 'quality', value: 0.2, passed: false, reason: 'inventó | datos' }],
    }),
    caseResult('c', false, { output: null, scores: [], error: 'timeout <30s>' }),
  ]);
  const report = compareRuns(candidate, baseline, { maxNewFailures: 0 });

  it('markdown marca fallos nuevos, escapa tablas y enlaza trazas', () => {
    const md = renderMarkdown(candidate, report, (id) => `http://jaeger/trace/${id}`);
    expect(md).toContain('regresión detectada');
    expect(md).toContain('`b` 🆕');
    expect(md).toContain('inventó \\| datos');
    expect(md).toContain('http://jaeger/trace/');
  });

  it('JUnit separa failures de errors y escapa XML', () => {
    const xml = renderJUnit(candidate);
    expect(xml).toContain('tests="3" failures="1" errors="1"');
    expect(xml).toContain('timeout &lt;30s&gt;');
  });
});

import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileBaselineStore } from '../../src/infrastructure/persistence/file/file-baseline-store.js';
import { FileRunRepository } from '../../src/infrastructure/persistence/file/file-run-repository.js';
import { FileSampleRepository } from '../../src/infrastructure/persistence/file/file-sample-repository.js';
import { FileSuiteRepository } from '../../src/infrastructure/persistence/file/file-suite-repository.js';
import { caseResult, completedRun } from '../support/fixtures.js';

const tmp = () => mkdtemp(join(tmpdir(), 'agent-evals-'));

describe('FileSuiteRepository', () => {
  it('carga y valida la suite y el dataset versionados en el repo', async () => {
    const repo = new FileSuiteRepository('evals/suites');
    const suite = await repo.get('support-agent');
    const dataset = await repo.loadDataset(suite);
    expect(suite.scorers.map((s) => s.type)).toContain('llm_judge');
    expect(dataset.cases.length).toBeGreaterThanOrEqual(15);
    await expect(repo.get('nope')).rejects.toThrow(/no existe/);
  });

  it('reporta archivo y línea de un caso inválido', async () => {
    const dir = await tmp();
    await writeFile(
      join(dir, 'x.suite.yaml'),
      'name: x\ndataset: x.jsonl\nagent: { type: support-demo }\nscorers: [{ type: contains }]\n',
    );
    await writeFile(join(dir, 'x.jsonl'), '{"id":"ok","input":"hola"}\n{"id":"bad id","input":"x"}\n');
    const repo = new FileSuiteRepository(dir);
    await expect(repo.loadDataset(await repo.get('x'))).rejects.toThrow(/x\.jsonl:2/);
  });

  it('rechaza suites con campos desconocidos', async () => {
    const dir = await tmp();
    await writeFile(
      join(dir, 'y.suite.yaml'),
      'name: y\ndataset: y.jsonl\nagent: { type: support-demo }\nscorers: [{ type: contains }]\nfoo: 1\n',
    );
    await expect(new FileSuiteRepository(dir).list()).rejects.toThrow(/y\.suite\.yaml/);
  });

  it('carga el set de calibración versionado (balanceado entre aprobados y reprobados)', async () => {
    const repo = new FileSuiteRepository('evals/suites');
    const examples = await repo.loadCalibration(await repo.get('support-agent'));
    const fails = examples.filter((e) => !e.humanPass).length;
    expect(fails).toBeGreaterThanOrEqual(5);
    expect(examples.length - fails).toBeGreaterThanOrEqual(5);
  });

  it('valida la calibración: línea inválida, JSON roto, ids duplicados y suite sin calibración', async () => {
    const dir = await tmp();
    const suite = (cal: string) =>
      `name: c\ndataset: c.jsonl\nagent: { type: support-demo }\nscorers: [{ type: contains }]\n${cal}`;
    await writeFile(join(dir, 'c.jsonl'), '{"id":"ok","input":"hola"}\n');
    await writeFile(join(dir, 'c.suite.yaml'), suite('calibration: { dataset: cal.jsonl }\n'));
    const repo = new FileSuiteRepository(dir);
    const ok = '{"id":"k1","input":"a","output":"b","humanPass":true}';

    await writeFile(join(dir, 'cal.jsonl'), `${ok}\n{"id":"k2","input":"a","output":"b"}\n`);
    await expect(repo.loadCalibration(await repo.get('c'))).rejects.toThrow(/cal\.jsonl:2/);
    await writeFile(join(dir, 'cal.jsonl'), `${ok}\n{roto\n`);
    await expect(repo.loadCalibration(await repo.get('c'))).rejects.toThrow(/cal\.jsonl:2 JSON inválido/);
    await writeFile(join(dir, 'cal.jsonl'), `${ok}\n${ok}\n`);
    await expect(repo.loadCalibration(await repo.get('c'))).rejects.toThrow(/duplicados/);
    await writeFile(join(dir, 'cal.jsonl'), '// vacío\n');
    await expect(repo.loadCalibration(await repo.get('c'))).rejects.toThrow(/vacío/);

    await writeFile(join(dir, 'c.suite.yaml'), suite(''));
    await expect(repo.loadCalibration(await repo.get('c'))).rejects.toThrow(/no declara/);
  });

  it('añade casos al JSONL sin duplicar ids', async () => {
    const dir = await tmp();
    await cp('evals', dir, { recursive: true });
    const repo = new FileSuiteRepository(join(dir, 'suites'));
    const suite = await repo.get('support-agent');
    await repo.appendCase(suite, { id: 'nuevo', input: 'hola', tags: ['from-production'] });
    expect(await readFile(join(dir, 'datasets/support-agent.jsonl'), 'utf8')).toContain('"id":"nuevo"');
    await expect(repo.appendCase(suite, { id: 'nuevo', input: 'x' })).rejects.toThrow(/ya existe/);
  });

  it('añade ejemplos al set de calibración sin duplicar ids', async () => {
    const dir = await tmp();
    await cp('evals', dir, { recursive: true });
    const repo = new FileSuiteRepository(join(dir, 'suites'));
    const suite = await repo.get('support-agent');
    const before = (await repo.loadCalibration(suite)).length;
    const example = {
      id: 'rev-smp_1',
      input: 'hola',
      output: 'adiós',
      humanPass: false,
      note: 'fuera de tema',
    };
    await repo.appendCalibration(suite, []);
    await repo.appendCalibration(suite, [example]);
    const after = await repo.loadCalibration(suite);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toEqual(example);
    await expect(repo.appendCalibration(suite, [example])).rejects.toThrow(/ya existe/);
  });
});

describe('artefactos versionados de solo lectura (Kubernetes)', () => {
  it('escribir dataset o baseline en un FS de solo lectura es un error de dominio claro', async () => {
    const { chmod } = await import('node:fs/promises');
    const dir = await tmp();
    await cp('evals', dir, { recursive: true });
    const repo = new FileSuiteRepository(join(dir, 'suites'));
    const suite = await repo.get('support-agent');
    await chmod(join(dir, 'datasets', 'support-agent.jsonl'), 0o444);
    await expect(repo.appendCase(suite, { id: 'ro', input: 'hola' })).rejects.toMatchObject({
      code: 'read_only_artifacts',
      message: expect.stringMatching(/El dataset es de solo lectura/) as unknown,
    });
    const baselines = join(dir, 'baselines');
    await chmod(baselines, 0o555);
    await expect(
      new FileBaselineStore(baselines).save(completedRun('r', [caseResult('a', true)])),
    ).rejects.toMatchObject({ code: 'read_only_artifacts' });
    await chmod(baselines, 0o755);
  });
});

describe('repositorios JSON', () => {
  it('guarda, busca y lista corridas por fecha descendente y suite', async () => {
    const repo = new FileRunRepository(await tmp());
    const older = completedRun('run_a', [caseResult('a', true)]);
    const newer = {
      ...completedRun('run_b', [caseResult('a', true)]),
      startedAt: '2026-11-28T00:00:00.000Z',
    };
    await repo.save(older);
    await repo.save(newer);
    expect((await repo.list()).map((r) => r.id)).toEqual(['run_b', 'run_a']);
    expect(await repo.list({ suite: 'otra' })).toEqual([]);
    expect(await repo.findById('run_zz')).toBeNull();
    expect(await repo.findById('../etc/passwd')).toBeNull();
    await expect(repo.save({ ...older, id: '../x' })).rejects.toThrow(/inválido/);
  });

  it('separa baselines por modo', async () => {
    const store = new FileBaselineStore(await tmp());
    await store.save(completedRun('run_off', [caseResult('a', true)]));
    expect((await store.get('demo', 'offline'))?.id).toBe('run_off');
    expect(await store.get('demo', 'live')).toBeNull();
  });

  it('guarda muestras de producción', async () => {
    const repo = new FileSampleRepository(await tmp());
    const sample = {
      id: 'smp_1',
      suite: 'demo',
      input: 'i',
      output: 'o',
      toolCalls: [],
      metadata: {},
      receivedAt: '2026-11-27T00:00:00Z',
      scores: [],
      passed: true,
    };
    await repo.save(sample);
    expect(await repo.findById('smp_1')).toEqual(sample);
    expect(await repo.list({ suite: 'demo' })).toHaveLength(1);
  });
});

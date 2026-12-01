import { appendFile, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import type { SuiteRepository } from '../../../application/ports/repositories.js';
import type { CalibrationExample } from '../../../domain/calibration/calibration.js';
import { createDataset, type Dataset, type EvalCase } from '../../../domain/dataset/eval-case.js';
import { DomainError, NotFoundError } from '../../../domain/shared/errors.js';
import type { SuiteDefinition } from '../../../domain/suite/suite.js';
import { versionedWrite } from './json-files.js';
import { CalibrationExampleSchema, EvalCaseSchema, SuiteSchema } from './suite-schema.js';

const SUITE_SUFFIX = '.suite.yaml';

/**
 * Suites en `evals/suites/*.suite.yaml`; el dataset (JSONL) se resuelve relativo a la suite.
 * JSONL porque cada caso es una línea: los diffs en PR son legibles y los merges triviales.
 */
export class FileSuiteRepository implements SuiteRepository {
  private readonly datasetPaths = new Map<string, string>();
  private readonly suitePaths = new Map<string, string>();

  constructor(private readonly dir: string) {}

  async list(): Promise<SuiteDefinition[]> {
    const files = (await readdir(this.dir)).filter((f) => f.endsWith(SUITE_SUFFIX)).sort();
    return Promise.all(files.map((f) => this.load(join(this.dir, f))));
  }

  async get(name: string): Promise<SuiteDefinition> {
    const suites = await this.list();
    const suite = suites.find((s) => s.name === name);
    if (!suite) throw new NotFoundError('Suite', name);
    return suite;
  }

  async loadDataset(suite: SuiteDefinition): Promise<Dataset> {
    const cases: EvalCase[] = await readJsonl(this.datasetPath(suite), EvalCaseSchema, 'invalid_case');
    return createDataset(suite.dataset, cases);
  }

  async loadCalibration(suite: SuiteDefinition): Promise<CalibrationExample[]> {
    if (!suite.calibration) {
      throw new DomainError(`La suite '${suite.name}' no declara 'calibration'`, 'no_calibration');
    }
    const examples = await readJsonl(
      this.calibrationPath(suite, suite.calibration.dataset),
      CalibrationExampleSchema,
      'invalid_calibration',
    );
    if (examples.length === 0) {
      throw new DomainError(`El set de calibración de '${suite.name}' está vacío`, 'empty_calibration');
    }
    const ids = new Set(examples.map((e) => e.id));
    if (ids.size !== examples.length) {
      throw new DomainError(`Ids duplicados en la calibración de '${suite.name}'`, 'duplicate_example');
    }
    return examples;
  }

  async appendCase(suite: SuiteDefinition, evalCase: EvalCase): Promise<void> {
    const dataset = await this.loadDataset(suite);
    if (dataset.cases.some((c) => c.id === evalCase.id)) {
      throw new DomainError(`El caso '${evalCase.id}' ya existe`, 'duplicate_case');
    }
    const line = `${JSON.stringify(EvalCaseSchema.parse(evalCase))}\n`;
    await versionedWrite('El dataset', () => appendFile(this.datasetPath(suite), line, 'utf8'));
  }

  async appendCalibration(suite: SuiteDefinition, examples: readonly CalibrationExample[]): Promise<void> {
    if (examples.length === 0) return;
    const existing = new Set((await this.loadCalibration(suite)).map((e) => e.id));
    const clash = examples.find((e) => existing.has(e.id));
    if (clash) throw new DomainError(`El ejemplo '${clash.id}' ya existe`, 'duplicate_example');
    const lines = examples.map((e) => JSON.stringify(CalibrationExampleSchema.parse(e))).join('\n');
    // loadCalibration ya validó que la suite declara `calibration`.
    const path = this.calibrationPath(suite, suite.calibration?.dataset ?? '');
    await versionedWrite('El set de calibración', () => appendFile(path, `${lines}\n`, 'utf8'));
  }

  private calibrationPath(suite: SuiteDefinition, dataset: string): string {
    const suitePath = this.suitePaths.get(suite.name);
    return resolve(suitePath === undefined ? this.dir : dirname(suitePath), dataset);
  }

  private datasetPath(suite: SuiteDefinition): string {
    return this.datasetPaths.get(suite.name) ?? resolve(this.dir, suite.dataset);
  }

  private async load(path: string): Promise<SuiteDefinition> {
    const parsed = SuiteSchema.safeParse(parseYaml(await readFile(path, 'utf8')));
    if (!parsed.success) throw new DomainError(`${path}: ${parsed.error.message}`, 'invalid_suite');
    this.suitePaths.set(parsed.data.name, path);
    this.datasetPaths.set(parsed.data.name, resolve(dirname(path), parsed.data.dataset));
    return parsed.data;
  }
}

/** JSONL validado línea a línea; los errores apuntan a `archivo:línea`. Admite líneas `//` como comentario. */
async function readJsonl<T>(path: string, schema: z.ZodType<T>, code: string): Promise<T[]> {
  const lines = (await readFile(path, 'utf8')).split('\n');
  const items: T[] = [];
  lines.forEach((line, i) => {
    if (line.trim() === '' || line.trimStart().startsWith('//')) return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      throw new DomainError(`${path}:${i + 1} JSON inválido`, code);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new DomainError(`${path}:${i + 1} inválido: ${parsed.error.message}`, code);
    items.push(parsed.data);
  });
  return items;
}

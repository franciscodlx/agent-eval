import { appendFile, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { SuiteRepository } from '../../../application/ports/repositories.js';
import { createDataset, type Dataset, type EvalCase } from '../../../domain/dataset/eval-case.js';
import { DomainError, NotFoundError } from '../../../domain/shared/errors.js';
import type { SuiteDefinition } from '../../../domain/suite/suite.js';
import { EvalCaseSchema, SuiteSchema } from './suite-schema.js';

const SUITE_SUFFIX = '.suite.yaml';

/**
 * Suites en `evals/suites/*.suite.yaml`; el dataset (JSONL) se resuelve relativo a la suite.
 * JSONL porque cada caso es una línea: los diffs en PR son legibles y los merges triviales.
 */
export class FileSuiteRepository implements SuiteRepository {
  private readonly datasetPaths = new Map<string, string>();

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
    const path = this.datasetPath(suite);
    const lines = (await readFile(path, 'utf8')).split('\n');
    const cases: EvalCase[] = [];
    lines.forEach((line, i) => {
      if (line.trim() === '' || line.trimStart().startsWith('//')) return;
      const parsed = EvalCaseSchema.safeParse(JSON.parse(line));
      if (!parsed.success) {
        throw new DomainError(`${path}:${i + 1} caso inválido: ${parsed.error.message}`, 'invalid_case');
      }
      cases.push(parsed.data);
    });
    return createDataset(suite.dataset, cases);
  }

  async appendCase(suite: SuiteDefinition, evalCase: EvalCase): Promise<void> {
    const dataset = await this.loadDataset(suite);
    if (dataset.cases.some((c) => c.id === evalCase.id)) {
      throw new DomainError(`El caso '${evalCase.id}' ya existe`, 'duplicate_case');
    }
    await appendFile(this.datasetPath(suite), `${JSON.stringify(EvalCaseSchema.parse(evalCase))}\n`, 'utf8');
  }

  private datasetPath(suite: SuiteDefinition): string {
    return this.datasetPaths.get(suite.name) ?? resolve(this.dir, suite.dataset);
  }

  private async load(path: string): Promise<SuiteDefinition> {
    const parsed = SuiteSchema.safeParse(parseYaml(await readFile(path, 'utf8')));
    if (!parsed.success) throw new DomainError(`${path}: ${parsed.error.message}`, 'invalid_suite');
    this.datasetPaths.set(parsed.data.name, resolve(dirname(path), parsed.data.dataset));
    return parsed.data;
  }
}

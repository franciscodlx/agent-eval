import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExperimentRepository } from '../../../application/ports/repositories.js';
import type { Experiment } from '../../../domain/experiment/experiment.js';
import { isSafeId, readAllJson, readJsonOrNull, safeFileName, writeJsonAtomic } from './json-files.js';

/** Un experimento por archivo JSON (las corridas A y B se guardan aparte y se referencian por id). */
export class FileExperimentRepository implements ExperimentRepository {
  constructor(private readonly dir: string) {}

  async save(experiment: Experiment): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeJsonAtomic(join(this.dir, `${safeFileName(experiment.id)}.json`), experiment);
  }

  findById(id: string): Promise<Experiment | null> {
    if (!isSafeId(id)) return Promise.resolve(null);
    return readJsonOrNull<Experiment>(join(this.dir, `${id}.json`));
  }

  async list(filter: { suite?: string; limit?: number } = {}): Promise<Experiment[]> {
    const all = await readAllJson<Experiment>(this.dir);
    return all
      .filter((e) => filter.suite === undefined || e.suite === filter.suite)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, filter.limit ?? 50);
  }
}

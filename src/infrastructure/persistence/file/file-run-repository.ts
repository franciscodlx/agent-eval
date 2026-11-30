import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunRepository } from '../../../application/ports/repositories.js';
import type { EvalRun } from '../../../domain/run/eval-run.js';
import { isSafeId, readAllJson, readJsonOrNull, safeFileName, writeJsonAtomic } from './json-files.js';

/** Una corrida por archivo JSON. Suficiente para un equipo; un adaptador SQL cumpliría el mismo puerto. */
export class FileRunRepository implements RunRepository {
  constructor(private readonly dir: string) {}

  async save(run: EvalRun): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeJsonAtomic(join(this.dir, `${safeFileName(run.id)}.json`), run);
  }

  /** Un id con caracteres no permitidos no puede existir: se trata como "no encontrado". */
  findById(id: string): Promise<EvalRun | null> {
    if (!isSafeId(id)) return Promise.resolve(null);
    return readJsonOrNull<EvalRun>(join(this.dir, `${id}.json`));
  }

  async list(filter: { suite?: string; limit?: number } = {}): Promise<EvalRun[]> {
    const runs = await readAllJson<EvalRun>(this.dir);
    return runs
      .filter((r) => filter.suite === undefined || r.suite === filter.suite)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, filter.limit ?? 100);
  }
}

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SampleRepository } from '../../../application/ports/repositories.js';
import type { ProductionSample } from '../../../domain/production/production-sample.js';
import { isSafeId, readAllJson, readJsonOrNull, safeFileName, writeJsonAtomic } from './json-files.js';

export class FileSampleRepository implements SampleRepository {
  constructor(private readonly dir: string) {}

  async save(sample: ProductionSample): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeJsonAtomic(join(this.dir, `${safeFileName(sample.id)}.json`), sample);
  }

  /** Un id con caracteres no permitidos no puede existir: se trata como "no encontrado". */
  findById(id: string): Promise<ProductionSample | null> {
    if (!isSafeId(id)) return Promise.resolve(null);
    return readJsonOrNull<ProductionSample>(join(this.dir, `${id}.json`));
  }

  async list(filter: { suite?: string; limit?: number } = {}): Promise<ProductionSample[]> {
    const samples = await readAllJson<ProductionSample>(this.dir);
    return samples
      .filter((s) => filter.suite === undefined || s.suite === filter.suite)
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .slice(0, filter.limit ?? 100);
  }
}

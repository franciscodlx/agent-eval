import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CandidateRepository } from '../../../application/ports/coverage.js';
import type { CaseCandidate, CandidateStatus } from '../../../domain/coverage/candidate.js';
import { isSafeId, readAllJson, readJsonOrNull, safeFileName, writeJsonAtomic } from './json-files.js';

/** Un candidato por archivo JSON. */
export class FileCandidateRepository implements CandidateRepository {
  constructor(private readonly dir: string) {}

  async save(candidate: CaseCandidate): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeJsonAtomic(join(this.dir, `${safeFileName(candidate.id)}.json`), candidate);
  }

  findById(id: string): Promise<CaseCandidate | null> {
    if (!isSafeId(id)) return Promise.resolve(null);
    return readJsonOrNull<CaseCandidate>(join(this.dir, `${id}.json`));
  }

  async list(
    filter: { suite?: string; status?: CandidateStatus; limit?: number } = {},
  ): Promise<CaseCandidate[]> {
    const all = await readAllJson<CaseCandidate>(this.dir);
    return all
      .filter((c) => filter.suite === undefined || c.suite === filter.suite)
      .filter((c) => filter.status === undefined || c.status === filter.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, filter.limit ?? 100);
  }
}

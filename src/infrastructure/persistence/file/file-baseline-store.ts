import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BaselineStore } from '../../../application/ports/repositories.js';
import type { EvalRun, RunMode } from '../../../domain/run/eval-run.js';
import { readJsonOrNull, safeFileName, versionedWrite, writeJsonAtomic } from './json-files.js';

/** `evals/baselines/<suite>.<mode>.json` — se versiona con el código y se revisa en el PR. */
export class FileBaselineStore implements BaselineStore {
  constructor(private readonly dir: string) {}

  private path(suite: string, mode: RunMode): string {
    return join(this.dir, `${safeFileName(suite)}.${mode}.json`);
  }

  get(suite: string, mode: RunMode): Promise<EvalRun | null> {
    return readJsonOrNull<EvalRun>(this.path(suite, mode));
  }

  async save(run: EvalRun): Promise<void> {
    await versionedWrite('El baseline', async () => {
      await mkdir(this.dir, { recursive: true });
      await writeJsonAtomic(this.path(run.suite, run.context.mode), run);
    });
  }
}

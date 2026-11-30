import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Clock, IdGenerator, SourceInfo } from '../../application/ports/system.js';

export const systemClock: Clock = { now: () => new Date() };

/** Ids ordenables por tiempo: `run_20261127T101500_ab12cd`. */
export const timestampIds: IdGenerator = {
  next(prefix) {
    const ts = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, '');
    return `${prefix}_${ts}_${randomBytes(3).toString('hex')}`;
  },
};

/** Commit y rama: primero variables de CI, luego git local; nunca falla. */
export function detectSource(env: NodeJS.ProcessEnv): SourceInfo {
  const git = (args: string[]): string | undefined => {
    try {
      return (
        execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] })
          .toString()
          .trim() || undefined
      );
    } catch {
      return undefined;
    }
  };
  const gitSha = env['GITHUB_SHA'] ?? env['CI_COMMIT_SHA'] ?? git(['rev-parse', '--short', 'HEAD']);
  // GITHUB_HEAD_REF existe vacío fuera de PRs: se descartan cadenas vacías.
  const nonEmpty = (v: string | undefined): string | undefined => (v === '' ? undefined : v);
  const gitRef =
    nonEmpty(env['GITHUB_HEAD_REF']) ??
    nonEmpty(env['GITHUB_REF_NAME']) ??
    nonEmpty(env['CI_COMMIT_REF_NAME']) ??
    git(['rev-parse', '--abbrev-ref', 'HEAD']);
  return { ...(gitSha && { gitSha }), ...(gitRef && { gitRef }) };
}

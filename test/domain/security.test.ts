import { describe, expect, it } from 'vitest';
import {
  can,
  parseApiKey,
  permissionsOf,
  takeToken,
  type Principal,
} from '../../src/domain/security/access.js';
import { chainEntry, GENESIS_HASH, verifyChain, type AuditEntry } from '../../src/domain/security/audit.js';
import { nodeCrypto } from '../../src/infrastructure/security/security.js';

const who = (...roles: Principal['roles']): Principal => ({ id: 'x', name: 'x', roles });
const hash = (t: string) => nodeCrypto.sha256(t);

describe('RBAC', () => {
  it('mínimo privilegio por rol; los roles se suman', () => {
    expect(permissionsOf(['viewer'])).toEqual(['read', 'metrics:read']);
    expect(can(who('ingest'), 'production:ingest')).toBe(true);
    expect(can(who('ingest'), 'read')).toBe(false); // una clave de ingesta filtrada no lee nada
    expect(can(who('reviewer'), 'review:label')).toBe(true);
    expect(can(who('reviewer'), 'dataset:write')).toBe(false);
    expect(can(who('operator'), 'baseline:promote')).toBe(false);
    expect(can(who('reviewer', 'operator'), 'run:start')).toBe(true);
    expect(permissionsOf(['admin'])).toContain('audit:read');
  });

  it('formato de clave ae_<id>_<secreto>', () => {
    expect(parseApiKey(`ae_abc12345_${'x'.repeat(43)}`)).toEqual({ id: 'abc12345' });
    expect(parseApiKey(' ae_abc12345_' + 'A_-9'.repeat(10) + ' ')).toEqual({ id: 'abc12345' });
    expect(parseApiKey('ae_abc_corto')).toBeNull();
    expect(parseApiKey('Bearer algo')).toBeNull();
  });

  it('cubeta de tokens: ráfaga, rechazo con Retry-After y recarga', () => {
    const limits = { capacity: 2, refillPerSec: 1 };
    let r = takeToken(undefined, 0, limits);
    r = takeToken(r.bucket, 0, limits);
    expect(r.allowed).toBe(true);
    const denied = takeToken(r.bucket, 0, limits);
    expect(denied).toMatchObject({ allowed: false, retryAfterMs: 1000 });
    expect(takeToken(denied.bucket, 1000, limits).allowed).toBe(true);
  });
});

describe('bitácora encadenada', () => {
  const build = (): AuditEntry[] => {
    const entries: AuditEntry[] = [];
    for (const action of ['run.start', 'baseline.promote', 'review.label'] as const) {
      entries.push(
        chainEntry(
          { actor: 'ana', action, target: 't', outcome: 'ok', details: { b: 1, a: 'x' } },
          entries.at(-1) ?? null,
          `2026-12-01T00:00:0${entries.length}Z`,
          hash,
        ),
      );
    }
    return entries;
  };

  it('encadena por hash y verifica íntegra', () => {
    const entries = build();
    expect(entries[0]?.prevHash).toBe(GENESIS_HASH);
    expect(entries[1]?.prevHash).toBe(entries[0]?.hash);
    expect(verifyChain(entries, hash)).toEqual({ valid: true, checked: 3 });
    expect(verifyChain([], hash).valid).toBe(true);
  });

  it('detecta alteración, borrado y reordenamiento', () => {
    const entries = build();
    const altered = entries.map((e, i) => (i === 1 ? { ...e, details: { force: true } } : e));
    expect(verifyChain(altered, hash)).toMatchObject({ valid: false, brokenAt: 2, reason: /alterada/ });

    const deleted = [entries[0], entries[2]].filter((e): e is AuditEntry => e !== undefined);
    expect(verifyChain(deleted, hash)).toMatchObject({ valid: false, brokenAt: 3, reason: /secuencia/ });

    // Reescribir una entrada y recalcular su hash no basta: la siguiente apunta al hash viejo.
    const forged = entries.map((e, i) =>
      i === 1 ? chainEntry({ ...e, details: { force: false } }, entries[0] ?? null, e.at, hash) : e,
    );
    expect(verifyChain(forged, hash)).toMatchObject({ valid: false, brokenAt: 3, reason: /prevHash/ });
  });
});

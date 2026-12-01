import { describe, expect, it } from 'vitest';
import type { DataStores } from '../../src/application/use-cases/storage-admin.js';
import {
  InMemoryCandidateRepository,
  InMemoryExperimentRepository,
  InMemoryRunRepository,
  InMemorySampleRepository,
} from '../../src/infrastructure/persistence/memory/in-memory.js';
import {
  InMemoryApiKeyStore,
  InMemoryAuditLog,
  nodeCrypto,
} from '../../src/infrastructure/security/security.js';
import { ExitCode, runCli } from '../../src/presentation/cli/cli.js';
import { buildTestApp, caseResult, completedRun } from '../support/fixtures.js';

const clock = { now: () => new Date('2026-12-01T10:00:00Z') };

/** Origen con datos "de archivos": 2 corridas, 1 clave y una bitácora de 2 entradas. */
async function filledSource(): Promise<DataStores & { audit: InMemoryAuditLog }> {
  const source = {
    runs: new InMemoryRunRepository(),
    samples: new InMemorySampleRepository(),
    experiments: new InMemoryExperimentRepository(),
    candidates: new InMemoryCandidateRepository(),
    keys: new InMemoryApiKeyStore(),
    audit: new InMemoryAuditLog(clock, nodeCrypto),
  };
  await source.runs.save(completedRun('r1', [caseResult('c1', true)]));
  await source.runs.save(completedRun('r2', [caseResult('c1', false)]));
  await source.keys.save({
    id: 'k1',
    name: 'ana',
    roles: ['admin'],
    keyHash: 'h',
    createdAt: '2026-12-01T09:00:00Z',
  });
  await source.audit.append({ actor: 'cli:ana', action: 'key.create', outcome: 'ok', target: 'k1' });
  await source.audit.append({
    actor: 'k1:ana',
    action: 'baseline.promote',
    outcome: 'ok',
    details: { force: true },
  });
  return source;
}

describe('StorageAdmin', () => {
  it('importa archivos conservando la cadena; es idempotente', async () => {
    const source = await filledSource();
    const ctx = buildTestApp({ importSource: source });
    expect((await ctx.services.storage.status()).importable).toBe(true);

    const first = await ctx.services.storage.importFromFiles();
    expect(first).toMatchObject({ runs: 2, samples: 0, keys: 1, audit: 2, auditSkipped: false });
    expect(await ctx.services.access.listKeys()).toHaveLength(1);
    expect(ctx.auditLog.entries).toEqual(source.audit.entries);

    const second = await ctx.services.storage.importFromFiles();
    expect(second).toMatchObject({ runs: 2, audit: 0, auditSkipped: true });
    expect((await ctx.runs.list()).length).toBe(2);

    const status = await ctx.services.storage.status();
    expect(status).toMatchObject({
      backend: 'file',
      schemaVersion: null,
      counts: { runs: 2, keys: 1, audit: 2 },
      audit: { valid: true },
      importable: false,
    });
  });

  it('se niega a importar una bitácora rota o a mezclar dos cadenas', async () => {
    const broken = await filledSource();
    broken.audit.entries[1] = { ...broken.audit.entries[1]!, details: { force: false } };
    await expect(buildTestApp({ importSource: broken }).services.storage.importFromFiles()).rejects.toThrow(
      /origen está rota \(entrada #2/,
    );

    const ctx = buildTestApp({ importSource: await filledSource() });
    await ctx.services.audit.record({ actor: 'x', action: 'run.start', outcome: 'ok' }); // otra cadena
    await expect(ctx.services.storage.importFromFiles()).rejects.toThrow(/otra cadena/);

    await expect(buildTestApp().services.storage.importFromFiles()).rejects.toThrow(/ya es de archivos/);
  });

  it('CLI: storage status / import (auditado) y uso', async () => {
    const ctx = buildTestApp({ importSource: await filledSource() });
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l), actor: 'cli:fran' };
    expect(await runCli(['storage', 'status'], ctx.services, io)).toBe(ExitCode.ok);
    expect(out.join('\n')).toMatch(/sin importar/);
    expect(await runCli(['storage', 'import'], ctx.services, io)).toBe(ExitCode.ok);
    expect(out.at(-1)).toMatch(/2 corridas .* 2 entradas de auditoría \(cadena conservada\)/);
    // La importación queda auditada al final de la cadena importada.
    expect(ctx.auditLog.entries.at(-1)).toMatchObject({
      seq: 3,
      action: 'storage.import',
      actor: 'cli:fran',
    });
    // Repetir la importación no falla aunque la bitácora ya creció (por la propia entrada storage.import).
    expect(await runCli(['storage', 'import'], ctx.services, io)).toBe(ExitCode.ok);
    expect(out.at(-1)).toMatch(/auditoría ya importada/);
    expect(ctx.auditLog.entries).toHaveLength(4);
    expect(await runCli(['storage', 'status'], ctx.services, io)).toBe(ExitCode.ok);
    expect(out.at(-1)).toMatch(/cadena de auditoría: íntegra/);
    expect(await runCli(['storage'], ctx.services, io)).toBe(ExitCode.usage);

    ctx.auditLog.entries[0] = { ...ctx.auditLog.entries[0]!, actor: 'otro' };
    expect(await runCli(['storage', 'status'], ctx.services, io)).toBe(ExitCode.regression);
  });
});

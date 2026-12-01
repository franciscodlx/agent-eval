import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { DataStores } from '../../src/application/use-cases/storage-admin.js';
import type { CaseCandidate } from '../../src/domain/coverage/candidate.js';
import type { Experiment } from '../../src/domain/experiment/experiment.js';
import type { ProductionSample } from '../../src/domain/production/production-sample.js';
import type { ApiKeyRecord } from '../../src/domain/security/access.js';
import { verifyChain } from '../../src/domain/security/audit.js';
import { FileCandidateRepository } from '../../src/infrastructure/persistence/file/file-candidate-repository.js';
import { FileExperimentRepository } from '../../src/infrastructure/persistence/file/file-experiment-repository.js';
import { FileRunRepository } from '../../src/infrastructure/persistence/file/file-run-repository.js';
import { FileSampleRepository } from '../../src/infrastructure/persistence/file/file-sample-repository.js';
import {
  InMemoryCandidateRepository,
  InMemoryExperimentRepository,
  InMemoryRunRepository,
  InMemorySampleRepository,
} from '../../src/infrastructure/persistence/memory/in-memory.js';
import {
  migrate,
  openDatabase,
  type Database,
} from '../../src/infrastructure/persistence/postgres/database.js';
import {
  PostgresApiKeyStore,
  PostgresAuditLog,
  PostgresCandidateRepository,
  PostgresExperimentRepository,
  PostgresRunRepository,
  PostgresSampleRepository,
} from '../../src/infrastructure/persistence/postgres/repositories.js';
import {
  FileApiKeyStore,
  FileAuditLog,
  InMemoryApiKeyStore,
  InMemoryAuditLog,
  nodeCrypto,
} from '../../src/infrastructure/security/security.js';
import { caseResult, completedRun } from '../support/fixtures.js';

/**
 * Contrato del almacenamiento: los tres adaptadores (memoria, archivos, PostgreSQL) deben
 * comportarse igual. PostgreSQL solo corre con TEST_DATABASE_URL (en CI hay un servicio):
 *   TEST_DATABASE_URL=postgres://evals:evals-dev@localhost:7532/evals pnpm test
 * Cada corrida usa un esquema propio y lo borra al terminar: nunca toca los datos reales.
 */
const PG_URL = process.env['TEST_DATABASE_URL'];
const clock = { now: () => new Date() };
const databases: { db: Database; schema: string }[] = [];

afterAll(async () => {
  for (const { db, schema } of databases) {
    await db.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.close();
  }
});

interface Backend {
  readonly name: string;
  make(): Promise<DataStores>;
}

const backends: Backend[] = [
  {
    name: 'memoria',
    make: () =>
      Promise.resolve({
        runs: new InMemoryRunRepository(),
        samples: new InMemorySampleRepository(),
        experiments: new InMemoryExperimentRepository(),
        candidates: new InMemoryCandidateRepository(),
        keys: new InMemoryApiKeyStore(),
        audit: new InMemoryAuditLog(clock, nodeCrypto),
      }),
  },
  {
    name: 'archivos',
    make: async () => {
      const dir = await mkdtemp(join(tmpdir(), 'contract-'));
      return {
        runs: new FileRunRepository(join(dir, 'runs')),
        samples: new FileSampleRepository(join(dir, 'samples')),
        experiments: new FileExperimentRepository(join(dir, 'experiments')),
        candidates: new FileCandidateRepository(join(dir, 'candidates')),
        keys: new FileApiKeyStore(join(dir, 'keys.json')),
        audit: new FileAuditLog(join(dir, 'audit', 'audit.jsonl'), clock, nodeCrypto),
      };
    },
  },
  ...(PG_URL
    ? [
        {
          name: 'postgres',
          make: async (): Promise<DataStores> => {
            const schema = `contract_${process.pid}_${databases.length}_${Date.now().toString(36)}`;
            const db = await openDatabase(PG_URL, { schema, max: 5 });
            databases.push({ db, schema });
            return {
              runs: new PostgresRunRepository(db.pool),
              samples: new PostgresSampleRepository(db.pool),
              experiments: new PostgresExperimentRepository(db.pool),
              candidates: new PostgresCandidateRepository(db.pool),
              keys: new PostgresApiKeyStore(db.pool),
              audit: new PostgresAuditLog(db.pool, clock, nodeCrypto),
            };
          },
        },
      ]
    : []),
];

const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const sample = (id: string, suite: string, minute: number): ProductionSample => ({
  id,
  suite,
  input: 'hola',
  output: 'ok',
  toolCalls: [{ name: 'get_order_status', input: { order_id: 'ORD-1' } }],
  metadata: { canal: 'web' },
  receivedAt: at(minute),
  scores: [{ scorer: 'quality', value: 0.9, passed: true, reason: 'bien' }],
  passed: true,
});

describe.each(backends)('contrato de almacenamiento: $name', (backend) => {
  it('corridas: upsert, búsqueda, orden por fecha desc, filtro por suite y límite', async () => {
    const { runs } = await backend.make();
    const run = (id: string, suite: string, minute: number) => ({
      ...completedRun(id, [caseResult('c1', true)]),
      suite,
      startedAt: at(minute),
    });
    await runs.save({ ...run('r1', 'a', 1), status: 'running' });
    await runs.save(run('r2', 'a', 3));
    await runs.save(run('r3', 'b', 2));
    await runs.save(run('r1', 'a', 1)); // upsert: pasa a completed

    expect((await runs.findById('r1'))?.status).toBe('completed');
    expect(await runs.findById('nope')).toBeNull();
    expect((await runs.list()).map((r) => r.id)).toEqual(['r2', 'r3', 'r1']);
    expect((await runs.list({ suite: 'a' })).map((r) => r.id)).toEqual(['r2', 'r1']);
    expect((await runs.list({ limit: 1 })).map((r) => r.id)).toEqual(['r2']);
    // El documento completo sobrevive al viaje (anidados, números, booleanos).
    expect(await runs.findById('r2')).toEqual(run('r2', 'a', 3));
  });

  it('muestras: la revisión se persiste en la misma muestra', async () => {
    const { samples } = await backend.make();
    await samples.save(sample('s1', 'a', 1));
    await samples.save(sample('s2', 'a', 2));
    await samples.save(sample('s3', 'b', 3));
    const reviewed: ProductionSample = {
      ...sample('s1', 'a', 1),
      review: { verdict: 'fail', reviewer: 'ana', reviewedAt: at(5), reason: 'audit' },
    };
    await samples.save(reviewed);
    expect(await samples.findById('s1')).toEqual(reviewed);
    expect((await samples.list({ suite: 'a' })).map((s) => s.id)).toEqual(['s2', 's1']);
    expect(await samples.list({ suite: 'zzz' })).toEqual([]);
  });

  it('experimentos: upsert de estado y listado', async () => {
    const { experiments } = await backend.make();
    const exp = (id: string, minute: number, status: Experiment['status']): Experiment => ({
      id,
      suite: 'a',
      mode: 'offline',
      status,
      createdAt: at(minute),
      a: { label: 'A' },
      b: { label: 'B', variant: 'x' },
    });
    await experiments.save(exp('e1', 1, 'running'));
    await experiments.save(exp('e2', 2, 'completed'));
    await experiments.save(exp('e1', 1, 'completed'));
    expect((await experiments.findById('e1'))?.status).toBe('completed');
    expect((await experiments.list({ suite: 'a' })).map((e) => e.id)).toEqual(['e2', 'e1']);
  });

  it('candidatos: upsert de estado, filtros por suite y estado, orden', async () => {
    const { candidates } = await backend.make();
    const cand = (
      id: string,
      suite: string,
      minute: number,
      status: CaseCandidate['status'],
    ): CaseCandidate => ({
      id,
      suite,
      status,
      source: 'coverage_gap',
      input: `consulta ${id}`,
      draft: { rubric: 'r', tags: ['candidate'], mustInclude: ['x'] },
      evidence: { sampleIds: ['s1', 's2'], size: 2, failRate: 0.5, nearestCaseId: 'c1', similarity: 0.12 },
      drafter: 'rules',
      createdAt: at(minute),
    });
    await candidates.save(cand('c1', 'a', 1, 'pending'));
    await candidates.save(cand('c2', 'a', 2, 'pending'));
    await candidates.save(cand('c3', 'b', 3, 'pending'));
    await candidates.save({ ...cand('c1', 'a', 1, 'accepted'), decidedBy: 'ana', caseId: 'cand-x' });
    expect(await candidates.findById('c1')).toMatchObject({ status: 'accepted', decidedBy: 'ana' });
    expect((await candidates.list({ suite: 'a' })).map((c) => c.id)).toEqual(['c2', 'c1']);
    expect((await candidates.list({ suite: 'a', status: 'pending' })).map((c) => c.id)).toEqual(['c2']);
    expect((await candidates.list({ status: 'pending', limit: 1 })).map((c) => c.id)).toEqual(['c3']);
    expect(await candidates.findById('c2')).toEqual(cand('c2', 'a', 2, 'pending'));
  });

  it('claves: alta, revocación (upsert) y búsqueda por id', async () => {
    const { keys } = await backend.make();
    const key: ApiKeyRecord = { id: 'k1', name: 'ana', roles: ['reviewer'], keyHash: 'h', createdAt: at(1) };
    await keys.save(key);
    await keys.save({ ...key, revokedAt: at(2) });
    expect(await keys.findById('k1')).toEqual({ ...key, revokedAt: at(2) });
    expect(await keys.list()).toHaveLength(1);
    expect(await keys.findById('nope')).toBeNull();
  });

  it('auditoría: agregados concurrentes forman una cadena contigua y válida', async () => {
    const { audit } = await backend.make();
    await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        audit.append({ actor: `u${i}`, action: 'run.start', outcome: 'ok', details: { i } }),
      ),
    );
    const entries = await audit.all();
    expect(entries.map((e) => e.seq)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(verifyChain(entries, (t) => nodeCrypto.sha256(t))).toEqual({ valid: true, checked: 15 });
  });

  it('auditoría: import conserva la cadena y solo sobre una bitácora vacía', async () => {
    const source = await backend.make();
    await source.audit.append({ actor: 'a', action: 'key.create', outcome: 'ok', target: 'k1' });
    await source.audit.append({
      actor: 'b',
      action: 'baseline.promote',
      outcome: 'ok',
      details: { force: true },
    });
    const entries = await source.audit.all();

    const target = await backend.make();
    await target.audit.import(entries);
    expect(await target.audit.all()).toEqual(entries);
    await expect(target.audit.import(entries)).rejects.toThrow(/no está vacía/);
    // Tras importar, los agregados nuevos continúan la misma cadena.
    await target.audit.append({ actor: 'c', action: 'run.start', outcome: 'ok' });
    expect(verifyChain(await target.audit.all(), (t) => nodeCrypto.sha256(t))).toEqual({
      valid: true,
      checked: 3,
    });
  });
});

describe.skipIf(!PG_URL)('PostgreSQL: migraciones y restricciones', () => {
  it('migraciones idempotentes, versión de esquema y nombre activo único', async () => {
    const schema = `contract_mig_${process.pid}_${Date.now().toString(36)}`;
    const db = await openDatabase(PG_URL ?? '', { schema, max: 2 });
    databases.push({ db, schema });
    expect(await db.schemaVersion()).toBe(2);
    expect(await migrate(db.pool)).toEqual([]); // nada pendiente

    const keys = new PostgresApiKeyStore(db.pool);
    const key: ApiKeyRecord = { id: 'k1', name: 'ana', roles: ['viewer'], keyHash: 'h', createdAt: at(1) };
    await keys.save(key);
    // La base de datos también impide dos claves activas con el mismo nombre.
    await expect(keys.save({ ...key, id: 'k2' })).rejects.toThrow(/api_keys_active_name_idx/);
    await keys.save({ ...key, revokedAt: at(2) });
    await expect(keys.save({ ...key, id: 'k2' })).resolves.toBeUndefined();
  });

  it('rechaza nombres de esquema que podrían inyectar SQL', async () => {
    await expect(openDatabase(PG_URL ?? '', { schema: 'x; DROP TABLE runs' })).rejects.toThrow(
      /Esquema inválido/,
    );
  });
});

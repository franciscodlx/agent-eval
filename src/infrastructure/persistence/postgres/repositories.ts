import type pg from 'pg';
import type {
  ExperimentRepository,
  RunRepository,
  SampleRepository,
} from '../../../application/ports/repositories.js';
import type { CandidateRepository } from '../../../application/ports/coverage.js';
import type { ApiKeyStore, AuditLog, CryptoProvider } from '../../../application/ports/security.js';
import type { CaseCandidate, CandidateStatus } from '../../../domain/coverage/candidate.js';
import type { Clock } from '../../../application/ports/system.js';
import type { Experiment } from '../../../domain/experiment/experiment.js';
import type { ProductionSample } from '../../../domain/production/production-sample.js';
import type { EvalRun } from '../../../domain/run/eval-run.js';
import type { ApiKeyRecord } from '../../../domain/security/access.js';
import { chainEntry, type AuditEntry, type AuditEvent } from '../../../domain/security/audit.js';
import { inTransaction } from './database.js';

interface Filter {
  suite?: string;
  limit?: number;
}

/** `WHERE suite = $1` opcional + LIMIT, siempre con parámetros (nunca concatenando valores). */
async function listDocs<T>(
  pool: pg.Pool,
  table: string,
  orderBy: string,
  filter: Filter,
  defaultLimit: number,
): Promise<T[]> {
  const params: unknown[] = [];
  const where = filter.suite === undefined ? '' : `WHERE suite = $${params.push(filter.suite)}`;
  const limit = `LIMIT $${params.push(filter.limit ?? defaultLimit)}`;
  const { rows } = await pool.query<{ data: T }>(
    `SELECT data FROM ${table} ${where} ORDER BY ${orderBy} DESC, id DESC ${limit}`,
    params,
  );
  return rows.map((r) => r.data);
}

async function findDoc<T>(pool: pg.Pool, table: string, id: string): Promise<T | null> {
  const { rows } = await pool.query<{ data: T }>(`SELECT data FROM ${table} WHERE id = $1`, [id]);
  return rows[0]?.data ?? null;
}

export class PostgresRunRepository implements RunRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(run: EvalRun): Promise<void> {
    await this.pool.query(
      `INSERT INTO runs (id, suite, status, mode, purpose, started_at, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data`,
      [
        run.id,
        run.suite,
        run.status,
        run.context.mode,
        run.context.purpose ?? 'standard',
        run.startedAt,
        run,
      ],
    );
  }

  findById(id: string): Promise<EvalRun | null> {
    return findDoc(this.pool, 'runs', id);
  }

  list(filter: Filter = {}): Promise<EvalRun[]> {
    return listDocs(this.pool, 'runs', 'started_at', filter, 100);
  }
}

export class PostgresSampleRepository implements SampleRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(sample: ProductionSample): Promise<void> {
    await this.pool.query(
      `INSERT INTO production_samples (id, suite, received_at, passed, reviewed, data)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET reviewed = EXCLUDED.reviewed, data = EXCLUDED.data`,
      [sample.id, sample.suite, sample.receivedAt, sample.passed, sample.review !== undefined, sample],
    );
  }

  findById(id: string): Promise<ProductionSample | null> {
    return findDoc(this.pool, 'production_samples', id);
  }

  list(filter: Filter = {}): Promise<ProductionSample[]> {
    return listDocs(this.pool, 'production_samples', 'received_at', filter, 100);
  }
}

export class PostgresExperimentRepository implements ExperimentRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(e: Experiment): Promise<void> {
    await this.pool.query(
      `INSERT INTO experiments (id, suite, status, created_at, data) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data`,
      [e.id, e.suite, e.status, e.createdAt, e],
    );
  }

  findById(id: string): Promise<Experiment | null> {
    return findDoc(this.pool, 'experiments', id);
  }

  list(filter: Filter = {}): Promise<Experiment[]> {
    return listDocs(this.pool, 'experiments', 'created_at', filter, 50);
  }
}

export class PostgresCandidateRepository implements CandidateRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(c: CaseCandidate): Promise<void> {
    await this.pool.query(
      `INSERT INTO case_candidates (id, suite, status, created_at, data) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data`,
      [c.id, c.suite, c.status, c.createdAt, c],
    );
  }

  findById(id: string): Promise<CaseCandidate | null> {
    return findDoc(this.pool, 'case_candidates', id);
  }

  async list(
    filter: { suite?: string; status?: CandidateStatus; limit?: number } = {},
  ): Promise<CaseCandidate[]> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (filter.suite !== undefined) where.push(`suite = $${params.push(filter.suite)}`);
    if (filter.status !== undefined) where.push(`status = $${params.push(filter.status)}`);
    const { rows } = await this.pool.query<{ data: CaseCandidate }>(
      `SELECT data FROM case_candidates ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, id DESC LIMIT $${params.push(filter.limit ?? 100)}`,
      params,
    );
    return rows.map((r) => r.data);
  }
}

export class PostgresApiKeyStore implements ApiKeyStore {
  constructor(private readonly pool: pg.Pool) {}

  async list(): Promise<ApiKeyRecord[]> {
    const { rows } = await this.pool.query<{ data: ApiKeyRecord }>('SELECT data FROM api_keys ORDER BY id');
    return rows.map((r) => r.data);
  }

  findById(id: string): Promise<ApiKeyRecord | null> {
    return findDoc(this.pool, 'api_keys', id);
  }

  async save(record: ApiKeyRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO api_keys (id, name, revoked_at, data) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET revoked_at = EXCLUDED.revoked_at, data = EXCLUDED.data`,
      [record.id, record.name, record.revokedAt ?? null, record],
    );
  }
}

const AUDIT_LOCK = 'agent-evals:audit';

/**
 * Bitácora encadenada con un candado transaccional: leer el último eslabón e insertar el nuevo
 * es atómico aunque escriban varios procesos o réplicas a la vez (la carrera que el archivo
 * JSONL solo podía detectar, aquí no puede ocurrir). `seq` es la clave primaria: un hueco o un
 * duplicado es imposible.
 */
export class PostgresAuditLog implements AuditLog {
  constructor(
    private readonly pool: pg.Pool,
    private readonly clock: Clock,
    private readonly crypto: CryptoProvider,
  ) {}

  append(event: AuditEvent): Promise<AuditEntry> {
    return inTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [AUDIT_LOCK]);
      const { rows } = await client.query<{ data: AuditEntry }>(
        'SELECT data FROM audit_log ORDER BY seq DESC LIMIT 1',
      );
      const entry = chainEntry(event, rows[0]?.data ?? null, this.clock.now().toISOString(), (t) =>
        this.crypto.sha256(t),
      );
      await insertEntry(client, entry);
      return entry;
    });
  }

  async all(): Promise<AuditEntry[]> {
    const { rows } = await this.pool.query<{ data: AuditEntry }>('SELECT data FROM audit_log ORDER BY seq');
    return rows.map((r) => r.data);
  }

  async import(entries: readonly AuditEntry[]): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [AUDIT_LOCK]);
      const { rows } = await client.query<{ n: string }>('SELECT count(*) AS n FROM audit_log');
      if (Number(rows[0]?.n ?? 0) > 0) throw new Error('La bitácora de destino no está vacía');
      for (const e of entries) await insertEntry(client, e);
    });
  }
}

async function insertEntry(client: pg.PoolClient, e: AuditEntry): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (seq, at, actor, action, outcome, prev_hash, hash, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.seq, e.at, e.actor, e.action, e.outcome, e.prevHash, e.hash, e],
  );
}

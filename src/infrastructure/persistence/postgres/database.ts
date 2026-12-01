import pg from 'pg';

/**
 * Migraciones versionadas e idempotentes. Cada una se aplica una sola vez, dentro de una
 * transacción y con un candado consultivo: si arrancan varias instancias a la vez, solo una migra.
 * Nunca se edita una migración ya publicada; los cambios van en una nueva.
 */
export const MIGRATIONS: readonly {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}[] = [
  {
    version: 1,
    name: 'esquema inicial',
    sql: `
      -- Documento completo en JSONB + columnas indexadas para filtrar y ordenar: el dominio
      -- evoluciona sin migraciones por cada campo nuevo, y las consultas frecuentes siguen indexadas.
      CREATE TABLE runs (
        id          text PRIMARY KEY,
        suite       text NOT NULL,
        status      text NOT NULL,
        mode        text NOT NULL,
        purpose     text NOT NULL DEFAULT 'standard',
        started_at  timestamptz NOT NULL,
        data        jsonb NOT NULL
      );
      CREATE INDEX runs_suite_started_idx ON runs (suite, started_at DESC);
      CREATE INDEX runs_started_idx ON runs (started_at DESC);

      CREATE TABLE production_samples (
        id           text PRIMARY KEY,
        suite        text NOT NULL,
        received_at  timestamptz NOT NULL,
        passed       boolean NOT NULL,
        reviewed     boolean NOT NULL,
        data         jsonb NOT NULL
      );
      CREATE INDEX samples_suite_received_idx ON production_samples (suite, received_at DESC);

      CREATE TABLE experiments (
        id          text PRIMARY KEY,
        suite       text NOT NULL,
        status      text NOT NULL,
        created_at  timestamptz NOT NULL,
        data        jsonb NOT NULL
      );
      CREATE INDEX experiments_suite_created_idx ON experiments (suite, created_at DESC);

      CREATE TABLE api_keys (
        id          text PRIMARY KEY,
        name        text NOT NULL,
        revoked_at  timestamptz,
        data        jsonb NOT NULL
      );
      -- La regla "una clave activa por nombre" la garantiza también la base de datos.
      CREATE UNIQUE INDEX api_keys_active_name_idx ON api_keys (name) WHERE revoked_at IS NULL;

      CREATE TABLE audit_log (
        seq        bigint PRIMARY KEY,
        at         timestamptz NOT NULL,
        actor      text NOT NULL,
        action     text NOT NULL,
        outcome    text NOT NULL,
        prev_hash  text NOT NULL,
        hash       text NOT NULL UNIQUE,
        data       jsonb NOT NULL
      );
      CREATE INDEX audit_action_idx ON audit_log (action, seq DESC);
    `,
  },
  {
    version: 2,
    name: 'casos candidatos',
    sql: `
      CREATE TABLE case_candidates (
        id          text PRIMARY KEY,
        suite       text NOT NULL,
        status      text NOT NULL,
        created_at  timestamptz NOT NULL,
        data        jsonb NOT NULL
      );
      CREATE INDEX candidates_suite_status_idx ON case_candidates (suite, status, created_at DESC);
    `,
  },
];

const MIGRATION_LOCK = 'agent-evals:migrations';

export interface Database {
  readonly pool: pg.Pool;
  /** Versión de esquema aplicada. */
  schemaVersion(): Promise<number>;
  /** `SELECT 1`: la base responde (readiness). */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Crea el pool y aplica las migraciones pendientes.
 * @param options.schema esquema de PostgreSQL a usar (se crea si no existe). Aísla instalaciones
 *   que comparten base de datos y permite tests de contrato sin tocar los datos reales.
 */
export async function openDatabase(
  url: string,
  options: { max?: number; schema?: string } = {},
): Promise<Database> {
  const { schema } = options;
  if (schema !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error(`Esquema inválido: ${schema}`);
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: options.max ?? 10,
    idleTimeoutMillis: 30_000,
    ...(schema && { options: `-c search_path=${schema}` }),
  });
  pool.on('error', () => {
    // Un cliente inactivo que pierde la conexión no debe tumbar el proceso; el pool lo reemplaza.
  });
  // El nombre ya se validó contra un patrón estricto: no puede inyectar SQL.
  if (schema) await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await migrate(pool);
  return {
    pool,
    schemaVersion: async () => {
      const { rows } = await pool.query<{ v: number | null }>(
        'SELECT max(version) AS v FROM schema_migrations',
      );
      return rows[0]?.v ?? 0;
    },
    ping: async () => {
      await pool.query('SELECT 1');
    },
    close: () => pool.end(),
  };
}

export async function migrate(pool: pg.Pool): Promise<number[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [MIGRATION_LOCK]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version     integer PRIMARY KEY,
        name        text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ version: number }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.version));
    const pending = MIGRATIONS.filter((m) => !applied.has(m.version)).sort((a, b) => a.version - b.version);
    for (const m of pending) {
      await client.query(m.sql);
      await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
        m.version,
        m.name,
      ]);
    }
    await client.query('COMMIT');
    return pending.map((m) => m.version);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Ejecuta `fn` en una transacción (BEGIN/COMMIT, ROLLBACK si falla). */
export async function inTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

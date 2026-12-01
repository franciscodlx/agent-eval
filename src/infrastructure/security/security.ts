import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ApiKeyStore, AuditLog, CryptoProvider } from '../../application/ports/security.js';
import type { Clock } from '../../application/ports/system.js';
import type { ApiKeyRecord } from '../../domain/security/access.js';
import { chainEntry, type AuditEntry, type AuditEvent } from '../../domain/security/audit.js';
import { readJsonOrNull, writeJsonAtomic } from '../persistence/file/json-files.js';

export const nodeCrypto: CryptoProvider = {
  sha256: (text) => createHash('sha256').update(text, 'utf8').digest('hex'),
  randomToken: (bytes) => randomBytes(bytes).toString('base64url'),
  safeEqual: (a, b) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  },
};

/**
 * Claves en un archivo JSON (solo hashes). Se relee en cada consulta: una clave creada o
 * revocada desde la CLI vale de inmediato en el servidor, sin reiniciarlo.
 */
export class FileApiKeyStore implements ApiKeyStore {
  constructor(private readonly path: string) {}

  async list(): Promise<ApiKeyRecord[]> {
    return (await readJsonOrNull<ApiKeyRecord[]>(this.path)) ?? [];
  }

  async findById(id: string): Promise<ApiKeyRecord | null> {
    return (await this.list()).find((k) => k.id === id) ?? null;
  }

  async save(record: ApiKeyRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const others = (await this.list()).filter((k) => k.id !== record.id);
    await writeJsonAtomic(this.path, [...others, record]);
  }
}

/**
 * Bitácora JSONL encadenada. Los agregados se serializan dentro del proceso; entre procesos
 * (servidor y CLI a la vez) podría haber una carrera, y `audit verify` la detectaría.
 */
export class FileAuditLog implements AuditLog {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly clock: Clock,
    private readonly crypto: CryptoProvider,
  ) {}

  append(event: AuditEvent): Promise<AuditEntry> {
    const next = this.queue.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const entries = await this.all();
      const entry = chainEntry(event, entries.at(-1) ?? null, this.clock.now().toISOString(), (t) =>
        this.crypto.sha256(t),
      );
      await appendFile(this.path, `${JSON.stringify(entry)}\n`, 'utf8');
      return entry;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  import(entries: readonly AuditEntry[]): Promise<void> {
    const next = this.queue.then(async () => {
      if ((await this.all()).length > 0) throw new Error('La bitácora de destino no está vacía');
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, entries.map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  async all(): Promise<AuditEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return raw
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as AuditEntry);
  }
}

export class InMemoryApiKeyStore implements ApiKeyStore {
  private readonly items = new Map<string, ApiKeyRecord>();
  list(): Promise<ApiKeyRecord[]> {
    return Promise.resolve([...this.items.values()]);
  }
  findById(id: string): Promise<ApiKeyRecord | null> {
    return Promise.resolve(this.items.get(id) ?? null);
  }
  save(record: ApiKeyRecord): Promise<void> {
    this.items.set(record.id, record);
    return Promise.resolve();
  }
}

export class InMemoryAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];
  constructor(
    private readonly clock: Clock,
    private readonly crypto: CryptoProvider,
  ) {}
  append(event: AuditEvent): Promise<AuditEntry> {
    const entry = chainEntry(event, this.entries.at(-1) ?? null, this.clock.now().toISOString(), (t) =>
      this.crypto.sha256(t),
    );
    this.entries.push(entry);
    return Promise.resolve(entry);
  }
  all(): Promise<AuditEntry[]> {
    return Promise.resolve([...this.entries]);
  }
  import(entries: readonly AuditEntry[]): Promise<void> {
    if (this.entries.length > 0) return Promise.reject(new Error('La bitácora de destino no está vacía'));
    this.entries.push(...entries);
    return Promise.resolve();
  }
}

import {
  API_KEY_PREFIX,
  isRole,
  parseApiKey,
  type ApiKeyRecord,
  type Principal,
} from '../../domain/security/access.js';
import {
  verifyChain,
  type AuditEntry,
  type AuditEvent,
  type ChainVerification,
} from '../../domain/security/audit.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import type { ApiKeyStore, AuditLog, CryptoProvider } from '../ports/security.js';
import type { Clock } from '../ports/system.js';

export interface CreatedKey {
  /** Clave en claro: se muestra una sola vez y no se guarda. */
  readonly key: string;
  readonly record: Omit<ApiKeyRecord, 'keyHash'>;
}

const publicView = ({ keyHash: _hash, ...rest }: ApiKeyRecord): Omit<ApiKeyRecord, 'keyHash'> => rest;

/** Alta, revocación y autenticación de claves de API. */
export class AccessControl {
  constructor(
    private readonly keys: ApiKeyStore,
    private readonly crypto: CryptoProvider,
    private readonly clock: Clock,
  ) {}

  async createKey(input: { name: string; roles: readonly string[] }): Promise<CreatedKey> {
    const name = input.name.trim();
    if (!/^[\p{L}\p{N} ._@-]{1,64}$/u.test(name)) {
      throw new DomainError('Nombre inválido (1-64 letras, números, espacio, . _ @ -)', 'invalid_key');
    }
    const invalid = input.roles.filter((r) => !isRole(r));
    if (input.roles.length === 0 || invalid.length > 0) {
      throw new DomainError(`Roles inválidos: ${invalid.join(', ') || '(ninguno)'}`, 'invalid_key');
    }
    const roles = [...new Set(input.roles)].filter(isRole);
    if ((await this.keys.list()).some((k) => k.name === name && k.revokedAt === undefined)) {
      throw new DomainError(`Ya existe una clave activa para '${name}'`, 'duplicate_key');
    }
    const id = this.crypto
      .randomToken(9)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 12)
      .padEnd(8, '0');
    const key = `${API_KEY_PREFIX}_${id}_${this.crypto.randomToken(32)}`;
    const record: ApiKeyRecord = {
      id,
      name,
      roles,
      keyHash: this.crypto.sha256(key),
      createdAt: this.clock.now().toISOString(),
    };
    await this.keys.save(record);
    return { key, record: publicView(record) };
  }

  async listKeys(): Promise<Omit<ApiKeyRecord, 'keyHash'>[]> {
    return (await this.keys.list()).map(publicView);
  }

  async revoke(id: string): Promise<Omit<ApiKeyRecord, 'keyHash'>> {
    const record = await this.keys.findById(id);
    if (!record) throw new NotFoundError('Clave', id);
    if (record.revokedAt) return publicView(record);
    const revoked = { ...record, revokedAt: this.clock.now().toISOString() };
    await this.keys.save(revoked);
    return publicView(revoked);
  }

  /** null si la clave no existe, está revocada o no coincide (sin distinguir el motivo hacia fuera). */
  async authenticate(key: string): Promise<Principal | null> {
    const parsed = parseApiKey(key);
    if (!parsed) return null;
    const record = await this.keys.findById(parsed.id);
    if (!record || record.revokedAt !== undefined) return null;
    if (!this.crypto.safeEqual(this.crypto.sha256(key.trim()), record.keyHash)) return null;
    return { id: record.id, name: record.name, roles: record.roles };
  }
}

/** Registro y verificación de la bitácora de auditoría. */
export class AuditTrail {
  constructor(
    private readonly log: AuditLog,
    private readonly crypto: CryptoProvider,
  ) {}

  record(event: AuditEvent): Promise<AuditEntry> {
    return this.log.append(event);
  }

  /** Más recientes primero. */
  async list(limit = 100): Promise<AuditEntry[]> {
    return (await this.log.all()).reverse().slice(0, limit);
  }

  async verify(): Promise<ChainVerification> {
    return verifyChain(await this.log.all(), (t) => this.crypto.sha256(t));
  }
}

export const actorOf = (p: Principal): string => `${p.id}:${p.name}`;

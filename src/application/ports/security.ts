import type { ApiKeyRecord } from '../../domain/security/access.js';
import type { AuditEntry, AuditEvent } from '../../domain/security/audit.js';

/** Primitivas criptográficas: el dominio y la aplicación no dependen de `node:crypto`. */
export interface CryptoProvider {
  sha256(text: string): string;
  /** Token aleatorio seguro en base64url. */
  randomToken(bytes: number): string;
  /** Comparación en tiempo constante (evita ataques de temporización). */
  safeEqual(a: string, b: string): boolean;
}

export interface ApiKeyStore {
  list(): Promise<ApiKeyRecord[]>;
  findById(id: string): Promise<ApiKeyRecord | null>;
  save(record: ApiKeyRecord): Promise<void>;
}

/** Bitácora solo de agregado: no hay update ni delete en el contrato. */
export interface AuditLog {
  append(event: AuditEvent): Promise<AuditEntry>;
  /** Todas las entradas, en orden. */
  all(): Promise<AuditEntry[]>;
  /**
   * Copia entradas ya encadenadas (migración entre almacenamientos) conservando seq, fechas y
   * hashes. Solo sobre una bitácora vacía: mezclar dos cadenas rompería la verificación.
   */
  import(entries: readonly AuditEntry[]): Promise<void>;
}

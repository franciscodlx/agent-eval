/**
 * Bitácora de auditoría encadenada: cada entrada incluye el hash de la anterior. Alterar,
 * borrar o reordenar una entrada rompe la cadena desde ese punto, y `verifyChain` lo detecta.
 * Responde "quién bajó la vara del baseline", "quién etiquetó esto", "quién creó esta clave".
 */

export const AUDIT_ACTIONS = [
  'run.start',
  'experiment.start',
  'robustness.start',
  'calibration.run',
  'baseline.promote',
  'sample.promote',
  'review.label',
  'calibration.export',
  'key.create',
  'key.revoke',
  'storage.import',
  'candidate.accept',
  'candidate.reject',
  'access.denied',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export type AuditDetails = Readonly<Record<string, string | number | boolean>>;

export interface AuditEvent {
  /** `principal.id:nombre` o `cli:<usuario>`. */
  readonly actor: string;
  readonly action: AuditAction;
  readonly target?: string;
  readonly outcome: 'ok' | 'denied';
  readonly details?: AuditDetails;
}

export interface AuditEntry extends AuditEvent {
  readonly seq: number;
  readonly at: string;
  readonly prevHash: string;
  readonly hash: string;
}

export const GENESIS_HASH = '0'.repeat(64);

/** Serialización estable (claves ordenadas) de todo lo que cubre el hash. */
export function canonicalEntry(entry: Omit<AuditEntry, 'hash'>): string {
  const sortKeys = (value: unknown): unknown =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, sortKeys(v)]),
        )
      : value;
  return JSON.stringify(sortKeys(entry));
}

export function chainEntry(
  event: AuditEvent,
  previous: AuditEntry | null,
  at: string,
  hash: (text: string) => string,
): AuditEntry {
  // Solo los campos del evento: un objeto con propiedades extra (p. ej. un `hash` previo) no debe
  // colarse en el contenido cubierto por el hash.
  const base = {
    actor: event.actor,
    action: event.action,
    ...(event.target !== undefined && { target: event.target }),
    outcome: event.outcome,
    ...(event.details !== undefined && { details: event.details }),
    seq: (previous?.seq ?? 0) + 1,
    at,
    prevHash: previous?.hash ?? GENESIS_HASH,
  };
  return { ...base, hash: hash(canonicalEntry(base)) };
}

export interface ChainVerification {
  readonly valid: boolean;
  readonly checked: number;
  /** Primera entrada inválida y por qué. */
  readonly brokenAt?: number;
  readonly reason?: string;
}

export function verifyChain(
  entries: readonly AuditEntry[],
  hash: (text: string) => string,
): ChainVerification {
  let previous: AuditEntry | null = null;
  for (const entry of entries) {
    const expectedSeq = (previous?.seq ?? 0) + 1;
    const fail = (reason: string): ChainVerification => ({
      valid: false,
      checked: entries.length,
      brokenAt: entry.seq,
      reason,
    });
    if (entry.seq !== expectedSeq)
      return fail(`secuencia ${entry.seq}, se esperaba ${expectedSeq} (falta o sobra una entrada)`);
    if (entry.prevHash !== (previous?.hash ?? GENESIS_HASH))
      return fail('prevHash no coincide con la entrada anterior');
    const { hash: stored, ...rest } = entry;
    if (hash(canonicalEntry(rest)) !== stored)
      return fail('el contenido no coincide con su hash (entrada alterada)');
    previous = entry;
  }
  return { valid: true, checked: entries.length };
}

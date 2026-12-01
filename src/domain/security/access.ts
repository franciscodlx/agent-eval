/**
 * Control de acceso por roles (RBAC) con mínimo privilegio. Cada rol corresponde a una persona
 * o sistema real: quien mira, quien ejecuta evals, quien etiqueta, el backend que envía tráfico
 * de producción y quien administra (baselines, datasets, auditoría).
 */

export const ROLES = ['viewer', 'operator', 'reviewer', 'ingest', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export const isRole = (r: string): r is Role => (ROLES as readonly string[]).includes(r);

export const PERMISSIONS = [
  'read',
  'metrics:read',
  'run:start',
  'calibration:run',
  'review:label',
  'dataset:write',
  'baseline:promote',
  'production:ingest',
  'audit:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const GRANTS: Record<Role, readonly Permission[]> = {
  viewer: ['read', 'metrics:read'],
  operator: ['read', 'metrics:read', 'run:start', 'calibration:run'],
  reviewer: ['read', 'review:label'],
  // El backend del agente solo envía muestras: si su clave se filtra, no puede leer ni cambiar nada.
  ingest: ['production:ingest'],
  admin: PERMISSIONS,
};

export interface Principal {
  readonly id: string;
  readonly name: string;
  readonly roles: readonly Role[];
}

export const permissionsOf = (roles: readonly Role[]): Permission[] =>
  PERMISSIONS.filter((p) => roles.some((r) => GRANTS[r].includes(p)));

export const can = (principal: Principal, permission: Permission): boolean =>
  principal.roles.some((r) => GRANTS[r].includes(permission));

/** Identidad cuando la autenticación está desactivada (solo desarrollo local). */
export const DEV_PRINCIPAL: Principal = { id: 'dev', name: 'dev (sin autenticación)', roles: ['admin'] };

/** Clave de API: se guarda solo el hash; la clave en claro se muestra una única vez al crearla. */
export interface ApiKeyRecord {
  readonly id: string;
  readonly name: string;
  readonly roles: readonly Role[];
  /** SHA-256 hex de la clave completa. */
  readonly keyHash: string;
  readonly createdAt: string;
  readonly revokedAt?: string;
}

/** Formato `ae_<id>_<secreto>`: el id permite buscar el registro sin comparar contra todos. */
export const API_KEY_PREFIX = 'ae';

export function parseApiKey(key: string): { id: string } | null {
  const match = /^ae_([a-z0-9]{8,32})_([A-Za-z0-9_-]{32,})$/.exec(key.trim());
  return match?.[1] ? { id: match[1] } : null;
}

/** Cubeta de tokens: `capacity` de ráfaga y `refillPerSec` sostenido. Pura: el reloj se inyecta. */
export interface Bucket {
  readonly tokens: number;
  readonly updatedAtMs: number;
}

export function takeToken(
  bucket: Bucket | undefined,
  nowMs: number,
  limits: { capacity: number; refillPerSec: number },
): { allowed: boolean; bucket: Bucket; retryAfterMs: number } {
  const elapsed = bucket ? Math.max(0, nowMs - bucket.updatedAtMs) / 1000 : 0;
  const available = Math.min(
    limits.capacity,
    (bucket?.tokens ?? limits.capacity) + elapsed * limits.refillPerSec,
  );
  if (available >= 1) {
    return { allowed: true, bucket: { tokens: available - 1, updatedAtMs: nowMs }, retryAfterMs: 0 };
  }
  return {
    allowed: false,
    bucket: { tokens: available, updatedAtMs: nowMs },
    retryAfterMs: Math.ceil(((1 - available) / limits.refillPerSec) * 1000),
  };
}

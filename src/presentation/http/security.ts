import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { actorOf } from '../../application/use-cases/access-control.js';
import {
  can,
  DEV_PRINCIPAL,
  takeToken,
  type Bucket,
  type Permission,
  type Principal,
} from '../../domain/security/access.js';
import type { AuditAction, AuditDetails } from '../../domain/security/audit.js';
import type { AppServices } from '../app-services.js';

export interface AuthOptions {
  /** `off` solo para desarrollo local: todas las peticiones actúan como administrador. */
  readonly mode: 'api_key' | 'off';
  /** Permite leer /metrics sin clave (p. ej. Prometheus en una red privada). */
  readonly metricsPublic?: boolean;
  /** Límite de la ingesta de producción por clave: ráfaga y sostenido (req/s). */
  readonly ingestLimit?: { readonly capacity: number; readonly refillPerSec: number };
  readonly now?: () => number;
}

const LOCAL = 'principal';

/** Identidad autenticada de la petición (la fija `authenticate`). */
export function principalOf(res: Response): Principal {
  const p = res.locals[LOCAL] as Principal | undefined;
  if (!p) throw new Error('petición sin autenticar: falta el middleware authenticate');
  return p;
}

const bearer = (req: Request): string | null => {
  const header = req.headers.authorization;
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1] ?? null;
};

/** Resuelve la identidad: 401 si falta la clave o no es válida (sin decir por qué). */
export function authenticate(app: AppServices, auth: AuthOptions): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (auth.mode === 'off') {
      res.locals[LOCAL] = DEV_PRINCIPAL;
      next();
      return;
    }
    const key = bearer(req);
    if (!key) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
      return;
    }
    app.access
      .authenticate(key)
      .then(async (principal) => {
        if (principal) {
          res.locals[LOCAL] = principal;
          next();
          return;
        }
        // Clave presentada pero inválida o revocada: se audita (posible clave filtrada o fuerza bruta).
        await app.audit.record({
          actor: 'anonymous',
          action: 'access.denied',
          target: `${req.method} ${req.baseUrl}${req.path}`,
          outcome: 'denied',
          details: { reason: 'invalid_key' },
        });
        res
          .status(401)
          .set('WWW-Authenticate', 'Bearer error="invalid_token"')
          .json({ error: 'unauthorized' });
      })
      .catch(next);
  };
}

/** Exige un permiso: 403 auditado si la identidad no lo tiene. */
export function guard(app: AppServices, permission: Permission): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const principal = principalOf(res);
    if (can(principal, permission)) {
      next();
      return;
    }
    app.audit
      .record({
        actor: actorOf(principal),
        action: 'access.denied',
        target: `${req.method} ${req.baseUrl}${req.path}`,
        outcome: 'denied',
        details: { permission },
      })
      .then(() => {
        res.status(403).json({ error: 'forbidden', message: `Falta el permiso '${permission}'` });
      })
      .catch(next);
  };
}

/** Registra una acción sensible ya realizada, a nombre de la identidad de la petición. */
export function audit(
  app: AppServices,
  res: Response,
  action: AuditAction,
  target: string,
  details?: AuditDetails,
): Promise<unknown> {
  return app.audit.record({
    actor: actorOf(principalOf(res)),
    action,
    target,
    outcome: 'ok',
    ...(details && { details }),
  });
}

/** Cubeta de tokens por identidad: protege la ingesta de un cliente que se desboca. */
export function rateLimit(auth: AuthOptions): RequestHandler {
  const limits = auth.ingestLimit ?? { capacity: 40, refillPerSec: 20 };
  const now = auth.now ?? Date.now;
  const buckets = new Map<string, Bucket>();
  return (_req: Request, res: Response, next: NextFunction) => {
    const id = principalOf(res).id;
    const result = takeToken(buckets.get(id), now(), limits);
    buckets.set(id, result.bucket);
    if (result.allowed) {
      next();
      return;
    }
    res
      .status(429)
      .set('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)))
      .json({ error: 'rate_limited', retryAfterMs: result.retryAfterMs });
  };
}

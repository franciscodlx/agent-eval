import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { EvalMetrics } from '../../application/ports/metrics.js';
import type { Logger } from '../../application/ports/system.js';

/** Rutas de infraestructura: no se registran en el log de acceso (ruido de probes y scrapes). */
const QUIET = new Set(['/healthz', '/readyz', '/metrics']);
const REQUEST_ID = /^[\w.-]{1,64}$/;

/**
 * Por petición: id de correlación (`X-Request-Id`, se respeta el del cliente si es válido),
 * log de acceso estructurado y métrica `http.server.request.duration`. La ruta se registra
 * como plantilla (`/api/runs/:id`), nunca con el id: la cardinalidad de las métricas no crece
 * con el tráfico.
 */
export function observability(
  logger: Logger,
  metrics: EvalMetrics,
  now = () => performance.now(),
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.header('x-request-id');
    const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.locals['requestId'] = requestId;
    res.setHeader('X-Request-Id', requestId);
    const t0 = now();

    res.on('finish', () => {
      const durationMs = now() - t0;
      const route = routeOf(req);
      metrics.httpRequest({
        method: req.method,
        route,
        status: res.statusCode,
        durationMs,
      });
      if (QUIET.has(req.path) || route === 'static') return;
      const principal = res.locals['principal'] as { id?: string } | undefined;
      const entry = {
        requestId,
        method: req.method,
        route,
        status: res.statusCode,
        durationMs: Math.round(durationMs),
        ...(principal?.id !== undefined && { principal: principal.id }),
      };
      if (res.statusCode >= 500) logger.error('petición http', entry);
      else if (res.statusCode >= 400) logger.warn('petición http', entry);
      else logger.info('petición http', entry);
    });
    next();
  };
}

const res401 = (req: Request): boolean => req.res?.statusCode === 401;

/** Plantilla de la ruta que atendió la petición; `static` o `unmatched` si no hubo ruta de API. */
export function routeOf(req: Request): string {
  // Express tipa `req.route` como any: se valida en lugar de confiar en el tipo.
  const route: unknown = (req as { route?: unknown }).route;
  if (route !== null && typeof route === 'object' && 'path' in route && typeof route.path === 'string') {
    return `${req.baseUrl}${route.path}`;
  }
  // Rechazada antes de llegar a una ruta: por autenticación (401) o porque no existe.
  if (req.originalUrl.startsWith('/api/')) return res401(req) ? 'unauthenticated' : 'unmatched';
  return QUIET.has(req.path) ? req.path : 'static';
}

import { resolve } from 'node:path';
import { createHttpApp } from '../presentation/http/app.js';
import { createLogger } from '../infrastructure/system/logger.js';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';

const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
const container = await buildContainer(config, logger);

const app = createHttpApp(container.services, {
  publicDir: resolve(config.PUBLIC_DIR),
  logger,
  metricsHandler: container.metrics.handler,
  auth: {
    mode: config.AUTH_MODE,
    metricsPublic: config.METRICS_PUBLIC,
    ingestLimit: { capacity: config.INGEST_BURST, refillPerSec: config.INGEST_RATE_PER_SEC },
  },
  ...(config.TRACE_UI_URL && { traceUiUrl: config.TRACE_UI_URL }),
});

// La métrica de salud (drift) se recalcula periódicamente para que Prometheus no lea un valor
// viejo cuando nadie consulta el dashboard.
const HEALTH_REFRESH_MS = 30_000;
const healthTimer = setInterval(() => {
  container.services.monitor.overview().catch((error: unknown) => {
    logger.warn('no se pudo recalcular la salud de producción', { error: String(error) });
  });
}, HEALTH_REFRESH_MS).unref();

if (config.AUTH_MODE === 'off') {
  logger.warn('AUTH_MODE=off: la API no exige autenticación (solo para desarrollo local)');
}

const server = app.listen(config.PORT, () => {
  logger.info(`agent-evals escuchando en http://localhost:${config.PORT}`, {
    mode: config.mode,
    auth: config.AUTH_MODE,
  });
});

// Timeouts: protegen contra clientes lentos (slowloris) y dejan keep-alive por encima del timeout
// típico de un balanceador (60 s), para que no reutilice una conexión que el servidor ya cerró.
server.headersTimeout = 15_000;
server.requestTimeout = 60_000;
server.keepAliveTimeout = 65_000;

let shuttingDown = false;
const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  // 1) Readiness pasa a 503: el balanceador deja de enviar tráfico nuevo.
  // 2) Tras SHUTDOWN_DRAIN_MS se cierra el servidor (termina lo que está en curso).
  // 3) Se vacían trazas y métricas y se cierra la base de datos.
  container.services.readiness.startDraining();
  logger.info('apagando: drenando conexiones', { signal, drainMs: config.SHUTDOWN_DRAIN_MS });
  clearInterval(healthTimer);
  setTimeout(() => {
    server.close(() => {
      void container.shutdown().finally(() => process.exit(0));
    });
    server.closeIdleConnections();
  }, config.SHUTDOWN_DRAIN_MS).unref();
  setTimeout(() => process.exit(1), config.SHUTDOWN_DRAIN_MS + 15_000).unref();
};
process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

import { resolve } from 'node:path';
import { createHttpApp } from '../presentation/http/app.js';
import { createLogger } from '../infrastructure/system/logger.js';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';

const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
const container = buildContainer(config, logger);

const app = createHttpApp(container.services, {
  publicDir: resolve(config.PUBLIC_DIR),
  logger,
  ...(config.TRACE_UI_URL && { traceUiUrl: config.TRACE_UI_URL }),
});

const server = app.listen(config.PORT, () => {
  logger.info(`agent-evals escuchando en http://localhost:${config.PORT}`, { mode: config.mode });
});

const shutdown = (signal: string): void => {
  logger.info('apagando', { signal });
  server.close(() => {
    void container.shutdown().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

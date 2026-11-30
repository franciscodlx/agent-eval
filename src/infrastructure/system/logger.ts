import { pino } from 'pino';
import type { Logger } from '../../application/ports/system.js';

export function createLogger(options: { level: string; pretty: boolean; destination?: 1 | 2 }): Logger {
  const transport = options.pretty
    ? { target: 'pino-pretty', options: { destination: options.destination ?? 1, ignore: 'pid,hostname' } }
    : undefined;
  const log = pino(
    { level: options.level, ...(transport && { transport }) },
    transport ? undefined : pino.destination(options.destination ?? 1),
  );
  return {
    info: (msg, ctx) => {
      log.info(ctx ?? {}, msg);
    },
    warn: (msg, ctx) => {
      log.warn(ctx ?? {}, msg);
    },
    error: (msg, ctx) => {
      log.error(ctx ?? {}, msg);
    },
  };
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

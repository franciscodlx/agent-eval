import { userInfo } from 'node:os';
import { runCli, ExitCode } from '../presentation/cli/cli.js';
import { createLogger } from '../infrastructure/system/logger.js';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';

/** Punto de entrada de la CLI. Los logs van a stderr para no ensuciar la salida del reporte. */
async function main(): Promise<number> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return ExitCode.usage;
  }
  const logger = createLogger({
    level: config.LOG_LEVEL === 'info' ? 'warn' : config.LOG_LEVEL,
    pretty: config.LOG_PRETTY,
    destination: 2,
  });
  const container = await buildContainer(config, logger);
  try {
    return await runCli(process.argv.slice(2), container.services, {
      actor: `cli:${userInfo().username}`,
      out: (line) => {
        console.log(line);
      },
      err: (line) => {
        console.error(line);
      },
    });
  } finally {
    // Imprescindible: vacía los spans pendientes antes de salir (si no, se pierden en CI).
    await container.shutdown();
  }
}

process.exitCode = await main();

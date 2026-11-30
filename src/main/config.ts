import { z } from 'zod';
import type { RunMode } from '../domain/run/eval-run.js';

const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(7500),
  /** auto: live si hay credenciales de Anthropic, offline si no. */
  EVAL_MODE: z.enum(['auto', 'live', 'offline']).default('auto'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_AUTH_TOKEN: z.string().optional(),
  AGENT_MODEL: z.string().default('claude-opus-5-5'),
  AGENT_EFFORT: effort.default('low'),
  JUDGE_MODEL: z.string().default('claude-opus-5-5'),
  JUDGE_EFFORT: effort.default('medium'),
  CASE_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),

  OTEL_SERVICE_NAME: z.string().default('agent-evals'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  /** metadata_only (por defecto) o content: incluye prompts y respuestas en los spans. */
  OTEL_CONTENT_MODE: z.enum(['metadata_only', 'content']).default('metadata_only'),
  TRACE_UI_URL: z.url().optional(),

  DATA_DIR: z.string().default('.data'),
  SUITES_DIR: z.string().default('evals/suites'),
  BASELINES_DIR: z.string().default('evals/baselines'),
  PUBLIC_DIR: z.string().default('public'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  LOG_PRETTY: bool.default(false),
});

export type Env = z.infer<typeof EnvSchema>;

export interface Config extends Env {
  readonly mode: RunMode;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Variables vacías ("") se tratan como ausentes: típico en CI con secretos no definidos.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new Error(`Configuración inválida:\n${z.prettifyError(parsed.error)}`);
  }
  const hasCredentials = Boolean(parsed.data.ANTHROPIC_API_KEY ?? parsed.data.ANTHROPIC_AUTH_TOKEN);
  if (parsed.data.EVAL_MODE === 'live' && !hasCredentials) {
    throw new Error('EVAL_MODE=live requiere ANTHROPIC_API_KEY o ANTHROPIC_AUTH_TOKEN');
  }
  const mode: RunMode =
    parsed.data.EVAL_MODE === 'auto' ? (hasCredentials ? 'live' : 'offline') : parsed.data.EVAL_MODE;
  return { ...parsed.data, mode };
}

import type Anthropic from '@anthropic-ai/sdk';
import type { AgentResolver, AgentUnderTest } from '../../application/ports/agent.js';
import type { Telemetry } from '../../application/ports/telemetry.js';
import type { RunMode } from '../../domain/run/eval-run.js';
import { DomainError } from '../../domain/shared/errors.js';
import type { AgentSpec } from '../../domain/suite/suite.js';
import { HttpAgent } from './http-agent.js';
import { ClaudeSupportAgent, type Effort } from './support-demo/claude-support-agent.js';
import {
  REGRESSED_SYSTEM_PROMPT,
  SLOPPY_SYSTEM_PROMPT,
  SUPPORT_SYSTEM_PROMPT,
} from './support-demo/system-prompt.js';
import { ScriptedSupportAgent } from './support-demo/scripted-support-agent.js';

const VARIANTS = ['stable', 'regressed', 'flaky', 'sloppy', 'forgetful'] as const;
type Variant = (typeof VARIANTS)[number];
const isVariant = (v: string): v is Variant => (VARIANTS as readonly string[]).includes(v);

export interface AgentResolverConfig {
  readonly mode: RunMode;
  readonly client: Anthropic | null;
  readonly model: string;
  readonly effort: Effort;
  readonly telemetry: Telemetry;
}

export class DefaultAgentResolver implements AgentResolver {
  constructor(private readonly config: AgentResolverConfig) {}

  resolve(spec: AgentSpec): AgentUnderTest {
    switch (spec.type) {
      case 'http':
        return new HttpAgent(spec.url, spec.timeoutMs ?? 60_000);
      case 'support-demo': {
        const { mode, client, model, effort, telemetry } = this.config;
        const variant = spec.variant ?? 'stable';
        if (!isVariant(variant)) {
          throw new DomainError(
            `Variante desconocida: ${variant} (usa ${VARIANTS.join(', ')})`,
            'invalid_variant',
          );
        }
        if (mode === 'live' && client) {
          // En live no hace falta simular inestabilidad: el modelo real ya es no determinista.
          const prompt =
            variant === 'regressed'
              ? REGRESSED_SYSTEM_PROMPT
              : variant === 'sloppy'
                ? SLOPPY_SYSTEM_PROMPT
                : SUPPORT_SYSTEM_PROMPT;
          return new ClaudeSupportAgent(client, model, effort, prompt, variant, telemetry);
        }
        return new ScriptedSupportAgent(variant, telemetry);
      }
    }
  }
}

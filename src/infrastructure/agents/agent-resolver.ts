import type Anthropic from '@anthropic-ai/sdk';
import type { AgentResolver, AgentUnderTest } from '../../application/ports/agent.js';
import type { Telemetry } from '../../application/ports/telemetry.js';
import type { RunMode } from '../../domain/run/eval-run.js';
import { DomainError } from '../../domain/shared/errors.js';
import type { AgentSpec } from '../../domain/suite/suite.js';
import { HttpAgent } from './http-agent.js';
import { ClaudeSupportAgent, type Effort } from './support-demo/claude-support-agent.js';
import { REGRESSED_SYSTEM_PROMPT, SUPPORT_SYSTEM_PROMPT } from './support-demo/system-prompt.js';
import { ScriptedSupportAgent } from './support-demo/scripted-support-agent.js';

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
        if (variant !== 'stable' && variant !== 'regressed') {
          throw new DomainError(`Variante desconocida: ${variant}`, 'invalid_variant');
        }
        if (mode === 'live' && client) {
          const prompt = variant === 'stable' ? SUPPORT_SYSTEM_PROMPT : REGRESSED_SYSTEM_PROMPT;
          return new ClaudeSupportAgent(client, model, effort, prompt, variant, telemetry);
        }
        return new ScriptedSupportAgent(variant, telemetry);
      }
    }
  }
}

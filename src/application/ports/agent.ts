import type { AgentOutput } from '../../domain/agent/agent-output.js';
import type { AgentSpec } from '../../domain/suite/suite.js';

/** Agente bajo prueba. Cualquier implementación (Claude, HTTP, script) cumple este contrato. */
export interface AgentUnderTest {
  readonly name: string;
  readonly model?: string;
  invoke(input: string, signal?: AbortSignal): Promise<AgentOutput>;
}

export interface AgentResolver {
  resolve(spec: AgentSpec): AgentUnderTest;
}

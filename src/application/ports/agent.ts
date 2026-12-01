import type { AgentOutput, ChatTurn } from '../../domain/agent/agent-output.js';
import type { AgentSpec } from '../../domain/suite/suite.js';

/**
 * Agente bajo prueba. Cualquier implementación (Claude, HTTP, script) cumple este contrato.
 * Es sin estado: en una conversación, el runner le pasa el historial en cada turno (como una
 * API de chat), así cada caso es reproducible y los casos no se contaminan entre sí.
 */
export interface AgentUnderTest {
  readonly name: string;
  readonly model?: string;
  invoke(input: string, signal?: AbortSignal, history?: readonly ChatTurn[]): Promise<AgentOutput>;
}

export interface AgentResolver {
  resolve(spec: AgentSpec): AgentUnderTest;
}

export interface ToolCall {
  readonly name: string;
  readonly input: unknown;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Lo que un agente devuelve para un caso, independiente de cómo esté implementado. */
export interface AgentOutput {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage: TokenUsage;
  readonly costUsd: number;
  /** El modelo declinó por políticas de seguridad (stop_reason = refusal). */
  readonly refused?: boolean;
}

export const emptyUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

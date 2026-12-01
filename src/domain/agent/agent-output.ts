export interface ToolCall {
  readonly name: string;
  readonly input: unknown;
}

/** Un intercambio previo de la conversación (lo que el agente recibe como historial). */
export interface ChatTurn {
  readonly user: string;
  readonly assistant: string;
}

/** Turno de la transcripción evaluada: incluye las herramientas que el agente llamó en ese turno. */
export interface TranscriptTurn extends ChatTurn {
  readonly toolCalls: readonly ToolCall[];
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
  /** Solo en casos multi-turno: cada turno con su respuesta y sus herramientas. */
  readonly transcript?: readonly TranscriptTurn[];
}

export const emptyUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

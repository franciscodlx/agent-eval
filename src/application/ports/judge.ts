import type { ToolCall } from '../../domain/agent/agent-output.js';

export interface JudgeRequest {
  readonly rubric: string;
  readonly input: string;
  readonly output: string;
  readonly toolCalls: readonly ToolCall[];
  readonly expected?: string;
}

export interface JudgeVerdict {
  /** Normalizado a [0,1]. */
  readonly score: number;
  readonly reasoning: string;
  readonly costUsd: number;
}

/** LLM-as-judge. El adaptador real usa Claude; el offline es heurístico y está etiquetado como tal. */
export interface Judge {
  readonly model: string;
  evaluate(request: JudgeRequest): Promise<JudgeVerdict>;
}

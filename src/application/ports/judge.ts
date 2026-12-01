import type { ChatTurn, ToolCall } from '../../domain/agent/agent-output.js';

export interface JudgeRequest {
  readonly rubric: string;
  readonly input: string;
  readonly output: string;
  readonly toolCalls: readonly ToolCall[];
  readonly expected?: string;
  /** Turnos anteriores de la conversación: se evalúa la última respuesta en ese contexto. */
  readonly history?: readonly ChatTurn[];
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

export interface PairwiseCandidate {
  readonly output: string;
  readonly toolCalls: readonly ToolCall[];
}

export interface PairwiseRequest {
  readonly rubric: string;
  readonly input: string;
  readonly expected?: string;
  readonly first: PairwiseCandidate;
  readonly second: PairwiseCandidate;
}

export interface PairwiseVerdict {
  readonly preferred: 'first' | 'second' | 'tie';
  readonly reasoning: string;
  readonly costUsd: number;
}

/**
 * Juez por pares: ¿cuál de dos respuestas es mejor? Más sensible que puntuar cada una por
 * separado, pero con sesgo de posición: el caso de uso lo consulta en ambos órdenes.
 */
export interface PairwiseJudge {
  readonly model: string;
  compare(request: PairwiseRequest): Promise<PairwiseVerdict>;
}

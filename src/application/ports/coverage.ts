import type { ToolCall } from '../../domain/agent/agent-output.js';
import type { CandidateStatus, CaseCandidate, CaseDraft } from '../../domain/coverage/candidate.js';

export interface CandidateRepository {
  save(candidate: CaseCandidate): Promise<void>;
  findById(id: string): Promise<CaseCandidate | null>;
  /** Más recientes primero. */
  list(filter?: { suite?: string; status?: CandidateStatus; limit?: number }): Promise<CaseCandidate[]>;
}

export interface DraftRequest {
  /** Rúbrica general de la suite (lo que el juez ya exige a todos los casos). */
  readonly suiteRubric: string;
  readonly input: string;
  /** Respuesta real del agente en producción (contexto, no verdad). */
  readonly productionOutput: string;
  readonly toolCalls: readonly ToolCall[];
  /** Herramientas que el dataset ya conoce. */
  readonly knownTools: readonly string[];
  /** Motivos por los que la evaluación online reprobó la respuesta (si falló). */
  readonly failures: readonly string[];
  /** Etiquetas del caso más parecido del dataset. */
  readonly nearestTags: readonly string[];
}

/**
 * Redacta expectativas para un caso candidato. Es una propuesta: una persona la revisa siempre.
 * Por reglas en offline; con Claude en live (más específico, pero igual de "propuesta").
 */
export interface CaseDrafter {
  readonly name: string;
  draft(request: DraftRequest): Promise<CaseDraft>;
}

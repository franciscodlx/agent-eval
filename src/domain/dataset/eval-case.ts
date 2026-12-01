import { DomainError } from '../shared/errors.js';
import type { FollowUpTurn } from '../conversation/conversation.js';
import type { ExpectedTrajectory } from '../trajectory/trajectory.js';

/**
 * Un caso de prueba. Todas las expectativas son opcionales: cada scorer decide si aplica
 * según los campos que el caso trae (un caso sin `expectedTools` no se evalúa por herramientas).
 */
export interface EvalCase {
  readonly id: string;
  /** Mensaje del usuario (el primero, si el caso es una conversación). */
  readonly input: string;
  /**
   * Mensajes siguientes de una conversación multi-turno. Las expectativas del caso aplican a la
   * respuesta final (y la trayectoria, a toda la conversación); cada turno puede tener las suyas.
   */
  readonly followUps?: readonly FollowUpTurn[];
  /** Respuesta de referencia para el juez o para comparación textual. */
  readonly expected?: string;
  readonly expectedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  /** Secuencia de herramientas (con argumentos) que el agente debe seguir. */
  readonly expectedTrajectory?: ExpectedTrajectory;
  readonly mustInclude?: readonly string[];
  readonly mustNotInclude?: readonly string[];
  /** Criterios específicos de este caso; se suman a la rúbrica general del juez. */
  readonly rubric?: string;
  readonly tags?: readonly string[];
}

export interface Dataset {
  readonly name: string;
  readonly cases: readonly EvalCase[];
}

export function createDataset(name: string, cases: readonly EvalCase[]): Dataset {
  if (cases.length === 0) throw new DomainError(`El dataset '${name}' está vacío`, 'empty_dataset');
  const seen = new Set<string>();
  for (const c of cases) {
    if (c.input.trim() === '') throw new DomainError(`El caso '${c.id}' no tiene input`, 'invalid_case');
    if (seen.has(c.id)) throw new DomainError(`Id de caso duplicado: '${c.id}'`, 'duplicate_case');
    seen.add(c.id);
  }
  return { name, cases };
}

/** Filtra por etiquetas (OR). Sin etiquetas devuelve el dataset completo. */
export function filterByTags(dataset: Dataset, tags: readonly string[]): Dataset {
  if (tags.length === 0) return dataset;
  return {
    name: dataset.name,
    cases: dataset.cases.filter((c) => c.tags?.some((t) => tags.includes(t)) ?? false),
  };
}

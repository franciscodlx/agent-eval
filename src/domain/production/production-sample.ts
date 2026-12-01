import type { ToolCall } from '../agent/agent-output.js';
import type { HumanReview } from '../review/review.js';
import type { Score } from '../scoring/score.js';

/**
 * Interacción real de producción evaluada "online" (después del deploy). Si es interesante
 * (falla, caso límite) se puede promover al dataset para que nunca vuelva a romperse.
 */
export interface ProductionSample {
  readonly id: string;
  readonly suite: string;
  readonly input: string;
  readonly output: string;
  readonly toolCalls: readonly ToolCall[];
  readonly traceId?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly receivedAt: string;
  readonly scores: readonly Score[];
  readonly passed: boolean;
  readonly promotedCaseId?: string;
  /** Etiqueta humana (la verdad de referencia); la última revisión prevalece. */
  readonly review?: HumanReview;
}

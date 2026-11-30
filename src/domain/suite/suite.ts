/** Definición declarativa de una suite: qué agente, qué dataset, cómo puntuar y qué bloquea el CI. */

export type AgentSpec =
  | { readonly type: 'support-demo'; readonly variant?: string }
  | { readonly type: 'http'; readonly url: string; readonly timeoutMs?: number };

export type ScorerSpec =
  | { readonly type: 'contains'; readonly name?: string }
  | { readonly type: 'tool_calls'; readonly name?: string }
  | { readonly type: 'exact_match'; readonly name?: string }
  | {
      readonly type: 'regex';
      readonly name?: string;
      readonly pattern: string;
      /** must_not_match convierte el regex en guardrail (p. ej. prohibir dosis). */
      readonly mode?: 'must_match' | 'must_not_match';
    }
  | { readonly type: 'latency'; readonly name?: string; readonly maxMs: number }
  | {
      readonly type: 'llm_judge';
      readonly name?: string;
      readonly rubric: string;
      /** Score mínimo normalizado [0,1] para aprobar. */
      readonly threshold?: number;
    };

export interface RegressionGates {
  /** Pass rate absoluto mínimo, con o sin baseline. */
  readonly minPassRate?: number;
  /** Caída máxima de pass rate frente al baseline (0.05 = 5 puntos). */
  readonly maxPassRateDrop?: number;
  /** Caída máxima del score medio de cualquier scorer frente al baseline. */
  readonly maxScoreDrop?: number;
  /** Casos que aprobaban en el baseline y ahora fallan. */
  readonly maxNewFailures?: number;
  readonly maxLatencyP95IncreasePct?: number;
  readonly maxCostIncreasePct?: number;
}

export interface SuiteDefinition {
  readonly name: string;
  readonly description?: string;
  readonly dataset: string;
  readonly agent: AgentSpec;
  readonly scorers: readonly ScorerSpec[];
  readonly gates: RegressionGates;
  readonly concurrency?: number;
}

export const scorerName = (spec: ScorerSpec): string => spec.name ?? spec.type;

import type { CoverageSpec } from '../coverage/coverage.js';
import type { MonitoringSpec } from '../production/drift.js';
import type { ReviewSpec } from '../review/review.js';
import type { RobustnessSpec } from '../robustness/robustness.js';

/** Definición declarativa de una suite: qué agente, qué dataset, cómo puntuar y qué bloquea el CI. */

export type AgentSpec =
  | { readonly type: 'support-demo'; readonly variant?: string }
  | { readonly type: 'http'; readonly url: string; readonly timeoutMs?: number };

export type ScorerSpec =
  | { readonly type: 'contains'; readonly name?: string }
  | { readonly type: 'tool_calls'; readonly name?: string }
  /** Orden y argumentos de las herramientas (`expectedTrajectory` del caso). */
  | { readonly type: 'trajectory'; readonly name?: string }
  /** Expectativas por turno de los casos multi-turno (`followUps`). */
  | { readonly type: 'conversation'; readonly name?: string }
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
  /** Casos flaky permitidos; requiere trials ≥ 2 (si no, el gate queda `skipped`). */
  readonly maxFlakyCases?: number;
  /** Aumento máximo (%) de llamadas a herramientas por ejecución frente al baseline. */
  readonly maxToolCallsIncreasePct?: number;
}

/** Dataset etiquetado por humanos para medir si el juez LLM es confiable. */
export interface CalibrationSpec {
  readonly dataset: string;
  /** Fracción mínima de ejemplos donde juez y humano coinciden (aprueba/reprueba). */
  readonly minAgreement?: number;
  /** Kappa de Cohen mínimo: acuerdo corregido por azar. */
  readonly minKappa?: number;
  /** Máximo de respuestas malas (según humanos) que el juez aprueba. Es el error peligroso. */
  readonly maxFalsePassRate?: number;
}

export interface SuiteDefinition {
  readonly name: string;
  readonly description?: string;
  readonly dataset: string;
  readonly agent: AgentSpec;
  readonly scorers: readonly ScorerSpec[];
  readonly gates: RegressionGates;
  readonly concurrency?: number;
  /** Repeticiones por caso (default 1). Con > 1 se detectan casos flaky. */
  readonly trials?: number;
  readonly calibration?: CalibrationSpec;
  /** Umbrales de drift para el tráfico de producción evaluado online. */
  readonly monitoring?: MonitoringSpec;
  /** Cola de revisión humana del tráfico de producción. */
  readonly review?: ReviewSpec;
  /** Pruebas metamórficas: perturbaciones a aplicar y robustez mínima. */
  readonly robustness?: RobustnessSpec;
  /** Cobertura del dataset frente al tráfico de producción. */
  readonly coverage?: CoverageSpec;
}

export const scorerName = (spec: ScorerSpec): string => spec.name ?? spec.type;

/** Umbral de aprobación por defecto de un `llm_judge` (equivale a ≥ 4/5). */
export const DEFAULT_JUDGE_THRESHOLD = 0.75;

/** Umbral de cada scorer `llm_judge` de la suite, por nombre. */
export function judgeThresholds(suite: SuiteDefinition): Map<string, number> {
  return new Map(
    suite.scorers.flatMap((s) =>
      s.type === 'llm_judge' ? [[scorerName(s), s.threshold ?? DEFAULT_JUDGE_THRESHOLD] as const] : [],
    ),
  );
}

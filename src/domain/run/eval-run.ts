import type { AgentOutput } from '../agent/agent-output.js';
import { mean, percentile, round } from '../shared/stats.js';
import type { Score } from '../scoring/score.js';
import { DomainError } from '../shared/errors.js';
import { countRedundant } from '../trajectory/trajectory.js';

export type RunMode = 'live' | 'offline';
export type RunStatus = 'running' | 'completed' | 'failed';

/** Una ejecución de un caso contra el agente (con `trials: N` hay N por caso). */
export interface CaseAttempt {
  readonly output: AgentOutput | null;
  readonly scores: readonly Score[];
  readonly passed: boolean;
  readonly latencyMs: number;
  readonly traceId: string;
  readonly error?: string;
}

/**
 * Resultado de un caso. Los campos de `CaseAttempt` son los de la repetición representativa
 * (la primera que falló, o la primera si todas aprobaron) para que reportes y diffs sean simples.
 */
export interface CaseResult extends CaseAttempt {
  readonly caseId: string;
  readonly input: string;
  readonly tags: readonly string[];
  /** Todas las repeticiones; solo existe con trials > 1 (mantiene los baselines pequeños). */
  readonly attempts?: readonly CaseAttempt[];
}

export const attemptsOf = (r: CaseResult): readonly CaseAttempt[] => r.attempts ?? [r];

/** Flaky: el mismo caso aprueba en unas repeticiones y falla en otras. */
export function isFlaky(r: CaseResult): boolean {
  const all = attemptsOf(r);
  const passed = all.filter((a) => a.passed).length;
  return passed > 0 && passed < all.length;
}

/**
 * Agrega las repeticiones de un caso. Criterio pass^k: aprueba solo si aprueba en TODAS;
 * un agente que acierta "a veces" no es confiable en producción.
 */
export function aggregateAttempts(
  base: Pick<CaseResult, 'caseId' | 'input' | 'tags'>,
  attempts: readonly CaseAttempt[],
): CaseResult {
  const [first] = attempts;
  if (first === undefined) {
    throw new DomainError(`El caso '${base.caseId}' no tiene repeticiones`, 'no_attempts');
  }
  if (attempts.length === 1) return { ...base, ...first };
  const representative = attempts.find((a) => !a.passed) ?? first;
  return { ...base, ...representative, passed: attempts.every((a) => a.passed), attempts };
}

export interface ScorerSummary {
  readonly scorer: string;
  readonly mean: number;
  readonly passRate: number;
  readonly evaluated: number;
}

export interface RunSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
  readonly passRate: number;
  readonly scorers: readonly ScorerSummary[];
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly totalCostUsd: number;
  readonly totalTokens: number;
  /** Repeticiones por caso (máximo) y total de ejecuciones del agente. */
  readonly trials: number;
  readonly attempts: number;
  /** Fracción de ejecuciones individuales que aprobaron (pass@1 promedio). */
  readonly attemptPassRate: number;
  /** Casos con resultados mixtos entre repeticiones. */
  readonly flaky: number;
  /** Llamadas a herramientas por ejecución (ausente en corridas anteriores a la v0.5). */
  readonly avgToolCalls?: number;
  /** Llamadas idénticas a una anterior en la misma ejecución (pasos desperdiciados). */
  readonly redundantToolCalls?: number;
}

/** Contexto reproducible de la corrida: qué se evaluó, en qué commit y con qué modelos. */
export interface RunContext {
  readonly mode: RunMode;
  /** `robustness`: el dataset incluye variantes perturbadas; no sirve como baseline. */
  readonly purpose?: 'standard' | 'robustness';
  readonly agent: string;
  readonly agentModel?: string;
  readonly judgeModel?: string;
  readonly gitSha?: string;
  readonly gitRef?: string;
}

export interface EvalRun {
  readonly id: string;
  readonly suite: string;
  readonly status: RunStatus;
  readonly context: RunContext;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly results: readonly CaseResult[];
  readonly summary?: RunSummary;
  readonly error?: string;
}

/** Un caso aprueba si no hubo error y todos los scorers aplicables aprobaron. */
export const isCasePassed = (scores: readonly Score[], error?: string): boolean =>
  error === undefined && scores.every((s) => s.skipped === true || s.passed);

export function summarize(results: readonly CaseResult[]): RunSummary {
  const attempts = results.flatMap((r) => attemptsOf(r));
  const byScorer = new Map<string, Score[]>();
  for (const a of attempts) {
    for (const s of a.scores) {
      if (s.skipped === true) continue;
      const list = byScorer.get(s.scorer) ?? [];
      list.push(s);
      byScorer.set(s.scorer, list);
    }
  }

  const scorers = [...byScorer.entries()]
    .map(([scorer, scores]) => ({
      scorer,
      mean: round(mean(scores.map((s) => s.value))),
      passRate: round(scores.filter((s) => s.passed).length / scores.length),
      evaluated: scores.length,
    }))
    .sort((a, b) => a.scorer.localeCompare(b.scorer));

  const passed = results.filter((r) => r.passed).length;
  const latencies = attempts.map((a) => a.latencyMs);
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    errored: results.filter((r) => r.error !== undefined).length,
    passRate: results.length === 0 ? 0 : round(passed / results.length),
    scorers,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    totalCostUsd: round(
      attempts.reduce((acc, a) => acc + (a.output?.costUsd ?? 0), 0),
      6,
    ),
    totalTokens: attempts.reduce(
      (acc, a) => acc + (a.output ? a.output.usage.inputTokens + a.output.usage.outputTokens : 0),
      0,
    ),
    trials: Math.max(0, ...results.map((r) => attemptsOf(r).length)),
    attempts: attempts.length,
    attemptPassRate:
      attempts.length === 0 ? 0 : round(attempts.filter((a) => a.passed).length / attempts.length),
    flaky: results.filter(isFlaky).length,
    avgToolCalls:
      attempts.length === 0
        ? 0
        : round(attempts.reduce((acc, a) => acc + (a.output?.toolCalls.length ?? 0), 0) / attempts.length),
    redundantToolCalls: attempts.reduce((acc, a) => acc + countRedundant(a.output?.toolCalls ?? []), 0),
  };
}

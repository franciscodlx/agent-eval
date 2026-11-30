import type { AgentOutput } from '../agent/agent-output.js';
import { mean, percentile, round } from '../shared/stats.js';
import type { Score } from '../scoring/score.js';

export type RunMode = 'live' | 'offline';
export type RunStatus = 'running' | 'completed' | 'failed';

export interface CaseResult {
  readonly caseId: string;
  readonly input: string;
  readonly tags: readonly string[];
  readonly output: AgentOutput | null;
  readonly scores: readonly Score[];
  readonly passed: boolean;
  readonly latencyMs: number;
  readonly traceId: string;
  readonly error?: string;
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
}

/** Contexto reproducible de la corrida: qué se evaluó, en qué commit y con qué modelos. */
export interface RunContext {
  readonly mode: RunMode;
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
  const byScorer = new Map<string, Score[]>();
  for (const r of results) {
    for (const s of r.scores) {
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
  const latencies = results.map((r) => r.latencyMs);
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
      results.reduce((acc, r) => acc + (r.output?.costUsd ?? 0), 0),
      6,
    ),
    totalTokens: results.reduce(
      (acc, r) => acc + (r.output ? r.output.usage.inputTokens + r.output.usage.outputTokens : 0),
      0,
    ),
  };
}

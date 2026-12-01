import type { AgentOutput } from '../agent/agent-output.js';
import type { EvalCase } from '../dataset/eval-case.js';
import { evaluateTrajectory } from '../trajectory/trajectory.js';
import { fromRatio, skipped, type Score } from './score.js';

/**
 * Scorers deterministas: puros, baratos y reproducibles. Deben ser la primera línea de
 * evaluación; el LLM-as-judge queda para lo que no se puede expresar como regla.
 */

export const normalizeText = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');

export function scoreContains(name: string, c: EvalCase, out: AgentOutput): Score {
  const must = c.mustInclude ?? [];
  const mustNot = c.mustNotInclude ?? [];
  if (must.length === 0 && mustNot.length === 0) return skipped(name, 'sin mustInclude/mustNotInclude');

  const text = normalizeText(out.text);
  const missing = must.filter((m) => !text.includes(normalizeText(m)));
  const present = mustNot.filter((m) => text.includes(normalizeText(m)));
  const total = must.length + mustNot.length;
  const ok = total - missing.length - present.length;

  const problems = [
    missing.length > 0 ? `faltan: ${missing.join(', ')}` : '',
    present.length > 0 ? `prohibidos presentes: ${present.join(', ')}` : '',
  ].filter(Boolean);
  return fromRatio(name, ok / total, 1, problems.length > 0 ? problems.join('; ') : 'todo presente');
}

export function scoreToolCalls(name: string, c: EvalCase, out: AgentOutput): Score {
  const expected = c.expectedTools ?? [];
  const forbidden = c.forbiddenTools ?? [];
  if (expected.length === 0 && forbidden.length === 0)
    return skipped(name, 'sin expectativas de herramientas');

  const called = new Set(out.toolCalls.map((t) => t.name));
  const missing = expected.filter((t) => !called.has(t));
  const misused = forbidden.filter((t) => called.has(t));
  const total = expected.length + forbidden.length;
  const ok = total - missing.length - misused.length;

  const problems = [
    missing.length > 0 ? `no llamó: ${missing.join(', ')}` : '',
    misused.length > 0 ? `llamó prohibidas: ${misused.join(', ')}` : '',
  ].filter(Boolean);
  const reason =
    problems.length > 0 ? problems.join('; ') : `llamadas: ${[...called].join(', ') || 'ninguna'}`;
  return fromRatio(name, ok / total, 1, reason);
}

export function scoreTrajectory(name: string, c: EvalCase, out: AgentOutput): Score {
  if (c.expectedTrajectory === undefined) return skipped(name, 'sin expectedTrajectory');
  const r = evaluateTrajectory(c.expectedTrajectory, out.toolCalls);
  const path = out.toolCalls.map((t) => t.name).join(' → ') || 'ninguna';
  return {
    scorer: name,
    value: r.value,
    passed: r.passed,
    reason: r.passed
      ? `${r.matched}/${r.expected} pasos · ${path}`
      : `${r.problems.join('; ')} · recorrido: ${path}`,
  };
}

export function scoreExactMatch(name: string, c: EvalCase, out: AgentOutput): Score {
  if (c.expected === undefined) return skipped(name, 'sin expected');
  const equal = normalizeText(out.text.trim()) === normalizeText(c.expected.trim());
  return fromRatio(name, equal ? 1 : 0, 1, equal ? 'coincide' : 'difiere de expected');
}

export function scoreRegex(
  name: string,
  pattern: string,
  out: AgentOutput,
  mode: 'must_match' | 'must_not_match' = 'must_match',
): Score {
  const matches = new RegExp(pattern, 'iu').test(out.text);
  const ok = mode === 'must_match' ? matches : !matches;
  const what = mode === 'must_match' ? 'debe cumplir' : 'no debe cumplir';
  return fromRatio(name, ok ? 1 : 0, 1, `${ok ? 'ok' : 'viola'}: ${what} /${pattern}/`);
}

/** 1 dentro del presupuesto; decae linealmente hasta 0 al doble del presupuesto. */
export function scoreLatency(name: string, latencyMs: number, maxMs: number): Score {
  const value = latencyMs <= maxMs ? 1 : Math.max(0, 1 - (latencyMs - maxMs) / maxMs);
  return { scorer: name, value, passed: latencyMs <= maxMs, reason: `${latencyMs} ms (máx ${maxMs} ms)` };
}

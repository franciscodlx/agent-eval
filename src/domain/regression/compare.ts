import type { EvalRun, RunSummary } from '../run/eval-run.js';
import { pctChange, round } from '../shared/stats.js';
import type { RegressionGates } from '../suite/suite.js';
import { DomainError } from '../shared/errors.js';
import { verdictOf, type GateResult, type GateStatus } from '../shared/gate.js';

export type { GateResult, GateStatus } from '../shared/gate.js';

export interface CaseDiff {
  readonly caseId: string;
  readonly change: 'new_failure' | 'fixed' | 'added' | 'removed';
}

export interface RegressionReport {
  readonly suite: string;
  readonly candidateRunId: string;
  readonly baselineRunId: string | null;
  readonly verdict: 'pass' | 'fail';
  readonly gates: readonly GateResult[];
  readonly caseDiffs: readonly CaseDiff[];
  readonly warnings: readonly string[];
}

const requireSummary = (run: EvalRun): RunSummary => {
  if (run.status !== 'completed' || run.summary === undefined) {
    throw new DomainError(`La corrida ${run.id} no está completada`, 'run_not_completed');
  }
  return run.summary;
};

function diffCases(baseline: EvalRun, candidate: EvalRun): CaseDiff[] {
  const before = new Map(baseline.results.map((r) => [r.caseId, r.passed]));
  const after = new Map(candidate.results.map((r) => [r.caseId, r.passed]));
  const diffs: CaseDiff[] = [];
  for (const [caseId, passed] of after) {
    const prev = before.get(caseId);
    if (prev === undefined) diffs.push({ caseId, change: 'added' });
    else if (prev && !passed) diffs.push({ caseId, change: 'new_failure' });
    else if (!prev && passed) diffs.push({ caseId, change: 'fixed' });
  }
  for (const caseId of before.keys()) if (!after.has(caseId)) diffs.push({ caseId, change: 'removed' });
  return diffs;
}

const costPerAttempt = (s: RunSummary): number => (s.attempts > 0 ? s.totalCostUsd / s.attempts : 0);

/** Gate "menor o igual que el límite". Con `actual` null (sin baseline o no comparable) se omite. */
function upperBound(
  gate: string,
  actual: number | null,
  limit: number | undefined,
  unit: string,
): GateResult[] {
  if (limit === undefined) return [];
  if (actual === null) {
    return [{ gate, status: 'skipped', actual, limit, message: 'sin baseline comparable' }];
  }
  const status: GateStatus = actual <= limit ? 'pass' : 'fail';
  return [
    {
      gate,
      status,
      actual: round(actual),
      limit,
      message: `${round(actual, 2)}${unit} (máx ${limit}${unit})`,
    },
  ];
}

/**
 * Compara una corrida candidata contra el baseline y decide si el cambio puede entrar.
 * Regla de oro: un gate que no se puede medir se marca `skipped`, nunca `pass` silencioso.
 */
export function compareRuns(
  candidate: EvalRun,
  baseline: EvalRun | null,
  gates: RegressionGates,
): RegressionReport {
  const cand = requireSummary(candidate);
  const base = baseline ? requireSummary(baseline) : null;
  const warnings: string[] = [];
  const results: GateResult[] = [];

  if (baseline && baseline.context.mode !== candidate.context.mode) {
    warnings.push(
      `El baseline es '${baseline.context.mode}' y la candidata '${candidate.context.mode}': no son comparables.`,
    );
  }
  const comparable = base !== null && baseline?.context.mode === candidate.context.mode ? base : null;

  if (gates.minPassRate !== undefined) {
    const ok = cand.passRate >= gates.minPassRate;
    results.push({
      gate: 'min_pass_rate',
      status: ok ? 'pass' : 'fail',
      actual: cand.passRate,
      limit: gates.minPassRate,
      message: `${(cand.passRate * 100).toFixed(1)}% (mín ${(gates.minPassRate * 100).toFixed(1)}%)`,
    });
  }

  results.push(
    ...upperBound(
      'pass_rate_drop',
      comparable ? comparable.passRate - cand.passRate : null,
      gates.maxPassRateDrop,
      '',
    ),
  );

  if (gates.maxScoreDrop !== undefined) {
    for (const s of cand.scorers) {
      const prev = comparable?.scorers.find((b) => b.scorer === s.scorer);
      results.push(
        ...upperBound(`score_drop:${s.scorer}`, prev ? prev.mean - s.mean : null, gates.maxScoreDrop, ''),
      );
    }
  }

  const caseDiffs = baseline && comparable ? diffCases(baseline, candidate) : [];
  results.push(
    ...upperBound(
      'new_failures',
      comparable ? caseDiffs.filter((d) => d.change === 'new_failure').length : null,
      gates.maxNewFailures,
      '',
    ),
  );
  results.push(
    ...upperBound(
      'latency_p95_increase',
      comparable ? pctChange(comparable.latencyP95Ms, cand.latencyP95Ms) : null,
      gates.maxLatencyP95IncreasePct,
      '%',
    ),
  );
  // Costo por ejecución del agente: correr con más repeticiones no es una regresión de costo.
  results.push(
    ...upperBound(
      'cost_increase',
      comparable ? pctChange(costPerAttempt(comparable), costPerAttempt(cand)) : null,
      gates.maxCostIncreasePct,
      '%',
    ),
  );

  // Eficiencia: más pasos por ejecución = más latencia, costo y superficie de error.
  const prevSteps = comparable?.avgToolCalls;
  results.push(
    ...upperBound(
      'tool_calls_increase',
      prevSteps !== undefined && cand.avgToolCalls !== undefined
        ? pctChange(prevSteps, cand.avgToolCalls)
        : null,
      gates.maxToolCallsIncreasePct,
      '%',
    ),
  );

  if (gates.maxFlakyCases !== undefined) {
    results.push(
      ...(cand.trials < 2
        ? [
            {
              gate: 'flaky_cases',
              status: 'skipped' as const,
              actual: null,
              limit: gates.maxFlakyCases,
              message: 'requiere trials ≥ 2',
            },
          ]
        : upperBound('flaky_cases', cand.flaky, gates.maxFlakyCases, '')),
    );
  }
  if (comparable && comparable.trials !== cand.trials) {
    warnings.push(
      `Baseline con ${comparable.trials} repetición(es) por caso y candidata con ${cand.trials}: ` +
        'el pass rate pass^k es más estricto con más repeticiones.',
    );
  }

  if (!baseline) warnings.push('No hay baseline: solo se evalúan gates absolutos.');
  if (cand.errored > 0) warnings.push(`${cand.errored} caso(s) terminaron con error.`);

  return {
    suite: candidate.suite,
    candidateRunId: candidate.id,
    baselineRunId: baseline?.id ?? null,
    verdict: verdictOf(results),
    gates: results,
    caseDiffs,
    warnings,
  };
}

import { attemptsOf, type CaseResult, type EvalRun, type RunMode } from '../run/eval-run.js';
import { DomainError } from '../shared/errors.js';
import { bootstrapMeanCI, mcnemarExact, mean, round, wilsonInterval } from '../shared/stats.js';

/**
 * Experimento A/B: ¿la variante B es mejor que A, o la diferencia es ruido? Ambas corren sobre
 * el mismo dataset, así que se comparan **por pares** (caso a caso). El diseño pareado elimina
 * la variación entre casos (unos son más difíciles que otros) y detecta diferencias con muchos
 * menos casos que comparar dos pass rates independientes.
 */

export type ExperimentVerdict = 'b_better' | 'b_worse' | 'no_significant_difference' | 'insufficient_data';

/** Diferencia media B − A con intervalo bootstrap al 95%. */
export interface PairedDelta {
  readonly n: number;
  readonly meanA: number;
  readonly meanB: number;
  readonly diff: number;
  readonly low: number;
  readonly high: number;
  /** El intervalo excluye el 0: `higher` = B mayor que A. */
  readonly significant: 'higher' | 'lower' | null;
}

export interface ScorerDelta extends PairedDelta {
  readonly scorer: string;
}

export interface ExperimentAnalysis {
  /** Casos presentes en ambas corridas. */
  readonly pairs: number;
  readonly onlyInA: readonly string[];
  readonly onlyInB: readonly string[];
  readonly passRate: {
    readonly a: number;
    readonly b: number;
    readonly diff: number;
    /** Pares discordantes: solo A aprueba / solo B aprueba. */
    readonly onlyAPassed: number;
    readonly onlyBPassed: number;
    /** McNemar exacto, dos colas. */
    readonly pValue: number;
  };
  readonly scorers: readonly ScorerDelta[];
  readonly latencyMs: PairedDelta | null;
  readonly costUsd: PairedDelta | null;
  readonly toolCalls: PairedDelta | null;
  readonly discordant: readonly { readonly caseId: string; readonly passedIn: 'a' | 'b' }[];
  readonly alpha: number;
  readonly verdict: ExperimentVerdict;
  /** Explicación del veredicto y hallazgos secundarios, en lenguaje claro. */
  readonly findings: readonly string[];
  readonly warnings: readonly string[];
}

export type PairwisePreference = 'a' | 'b' | 'tie' | 'inconsistent';

export interface PairwiseCase {
  readonly caseId: string;
  /** `inconsistent`: el juez cambió de opinión al intercambiar el orden (sesgo de posición). */
  readonly preferred: PairwisePreference;
  readonly reasoning: string;
}

export interface PairwiseSummary {
  readonly judgeModel: string;
  readonly judged: number;
  readonly aWins: number;
  readonly bWins: number;
  readonly ties: number;
  readonly inconsistent: number;
  /** bWins / (aWins + bWins); null si no hubo preferencias firmes. */
  readonly bWinRate: number | null;
  readonly interval: { low: number; high: number } | null;
  readonly costUsd: number;
  readonly cases: readonly PairwiseCase[];
}

export interface ExperimentArm {
  readonly label: string;
  readonly variant?: string;
  readonly runId?: string;
}

export type ExperimentStatus = 'running' | 'completed' | 'failed';

export interface Experiment {
  readonly id: string;
  readonly suite: string;
  readonly mode: RunMode;
  readonly status: ExperimentStatus;
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly a: ExperimentArm;
  readonly b: ExperimentArm;
  readonly trials?: number;
  readonly analysis?: ExperimentAnalysis;
  readonly pairwise?: PairwiseSummary;
  readonly error?: string;
}

interface CaseMetrics {
  readonly passed: boolean;
  readonly scores: ReadonlyMap<string, number>;
  readonly latencyMs: number;
  readonly costUsd: number;
  readonly toolCalls: number;
}

/** Métricas de un caso promediadas sobre sus repeticiones (con `trials` > 1). */
function caseMetrics(r: CaseResult): CaseMetrics {
  const attempts = attemptsOf(r);
  const byScorer = new Map<string, number[]>();
  for (const a of attempts) {
    for (const s of a.scores) {
      if (s.skipped === true) continue;
      byScorer.set(s.scorer, [...(byScorer.get(s.scorer) ?? []), s.value]);
    }
  }
  return {
    passed: r.passed,
    scores: new Map([...byScorer].map(([k, v]) => [k, mean(v)])),
    latencyMs: mean(attempts.map((a) => a.latencyMs)),
    costUsd: mean(attempts.map((a) => a.output?.costUsd ?? 0)),
    toolCalls: mean(attempts.map((a) => a.output?.toolCalls.length ?? 0)),
  };
}

function pairedDelta(pairs: readonly (readonly [number, number])[]): PairedDelta | null {
  const ci = bootstrapMeanCI(pairs.map(([a, b]) => b - a));
  if (!ci) return null;
  return {
    n: pairs.length,
    meanA: round(mean(pairs.map(([a]) => a))),
    meanB: round(mean(pairs.map(([, b]) => b))),
    diff: ci.mean,
    low: ci.low,
    high: ci.high,
    significant: ci.low > 0 ? 'higher' : ci.high < 0 ? 'lower' : null,
  };
}

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

export function requireComparable(a: EvalRun, b: EvalRun): void {
  if (a.suite !== b.suite) {
    throw new DomainError(`Las corridas son de suites distintas (${a.suite} / ${b.suite})`, 'not_comparable');
  }
  if (a.context.mode !== b.context.mode) {
    throw new DomainError('No se comparan corridas offline con live', 'not_comparable');
  }
  if (a.status !== 'completed' || b.status !== 'completed') {
    throw new DomainError('Ambas corridas deben estar completadas', 'not_comparable');
  }
}

/**
 * Analiza B frente a A. La decisión usa el pass rate (McNemar): es la métrica que gobierna el
 * CI. Los scorers, latencia, costo y pasos se reportan con intervalos como hallazgos secundarios;
 * con muchos scorers alguno puede salir "significativo" por azar, por eso no deciden solos.
 */
export function analyzeExperiment(
  a: EvalRun,
  b: EvalRun,
  options: { alpha?: number; minPairs?: number } = {},
): ExperimentAnalysis {
  requireComparable(a, b);
  const alpha = options.alpha ?? 0.05;
  const minPairs = options.minPairs ?? 5;
  const byIdA = new Map(a.results.map((r) => [r.caseId, caseMetrics(r)]));
  const byIdB = new Map(b.results.map((r) => [r.caseId, caseMetrics(r)]));
  const ids = [...byIdA.keys()].filter((id) => byIdB.has(id));
  const pairs = ids.flatMap((id) => {
    const ma = byIdA.get(id);
    const mb = byIdB.get(id);
    return ma && mb ? [{ id, a: ma, b: mb }] : [];
  });

  const onlyAPassed = pairs.filter((p) => p.a.passed && !p.b.passed).length;
  const onlyBPassed = pairs.filter((p) => !p.a.passed && p.b.passed).length;
  const rateA = pairs.length === 0 ? 0 : round(pairs.filter((p) => p.a.passed).length / pairs.length);
  const rateB = pairs.length === 0 ? 0 : round(pairs.filter((p) => p.b.passed).length / pairs.length);
  const pValue = mcnemarExact(onlyAPassed, onlyBPassed);

  const scorerNames = [...new Set(pairs.flatMap((p) => [...p.a.scores.keys()]))].sort();
  const scorers = scorerNames.flatMap((scorer) => {
    const values = pairs.flatMap((p) => {
      const va = p.a.scores.get(scorer);
      const vb = p.b.scores.get(scorer);
      return va !== undefined && vb !== undefined ? [[va, vb] as const] : [];
    });
    const delta = pairedDelta(values);
    return delta ? [{ scorer, ...delta }] : [];
  });

  const metric = (pick: (m: CaseMetrics) => number) =>
    pairedDelta(pairs.map((p) => [pick(p.a), pick(p.b)] as const));
  const costUsd = metric((m) => m.costUsd);

  const findings: string[] = [];
  let verdict: ExperimentVerdict;
  if (pairs.length < minPairs) {
    verdict = 'insufficient_data';
    findings.push(`Solo ${pairs.length} casos pareados (mín ${minPairs}).`);
  } else if (pValue < alpha && onlyAPassed !== onlyBPassed) {
    verdict = onlyBPassed > onlyAPassed ? 'b_better' : 'b_worse';
    findings.push(
      `Pass rate ${pct(rateA)} → ${pct(rateB)}: ${onlyAPassed} caso(s) solo pasan en A y ${onlyBPassed} solo en B ` +
        `(McNemar p = ${pValue.toFixed(4)} < ${alpha}).`,
    );
  } else {
    verdict = 'no_significant_difference';
    findings.push(
      `Pass rate ${pct(rateA)} → ${pct(rateB)}: la diferencia no es significativa ` +
        `(${onlyAPassed} vs ${onlyBPassed} discordantes, McNemar p = ${pValue.toFixed(4)}).`,
    );
  }
  for (const s of scorers) {
    if (s.significant) {
      findings.push(
        `${s.scorer}: ${s.significant === 'higher' ? 'sube' : 'baja'} ${Math.abs(s.diff).toFixed(3)} ` +
          `(IC95% [${s.low.toFixed(3)}, ${s.high.toFixed(3)}]).`,
      );
    }
  }
  const toolCalls = metric((m) => m.toolCalls);
  if (toolCalls?.significant) {
    findings.push(
      `Pasos por caso: ${toolCalls.meanA.toFixed(2)} → ${toolCalls.meanB.toFixed(2)} ` +
        `(IC95% de la diferencia [${toolCalls.low.toFixed(2)}, ${toolCalls.high.toFixed(2)}]).`,
    );
  }

  const warnings: string[] = [];
  const onlyInA = [...byIdA.keys()].filter((id) => !byIdB.has(id));
  const onlyInB = [...byIdB.keys()].filter((id) => !byIdA.has(id));
  if (onlyInA.length + onlyInB.length > 0) {
    warnings.push(`${onlyInA.length + onlyInB.length} caso(s) no están en ambas corridas y se excluyen.`);
  }
  if (scorers.length > 3) {
    warnings.push(
      `Se comparan ${scorers.length} scorers: con α = ${alpha}, alguno puede parecer significativo por azar. ` +
        'La decisión usa solo el pass rate.',
    );
  }
  if ((a.summary?.trials ?? 1) !== (b.summary?.trials ?? 1)) {
    warnings.push(
      'Las corridas tienen distinto número de repeticiones: el pass rate pass^k no es comparable.',
    );
  }

  return {
    pairs: pairs.length,
    onlyInA,
    onlyInB,
    passRate: { a: rateA, b: rateB, diff: round(rateB - rateA), onlyAPassed, onlyBPassed, pValue },
    scorers,
    latencyMs: metric((m) => m.latencyMs),
    // Sin costo (offline) no hay nada que comparar: null en lugar de un "0 vs 0" engañoso.
    costUsd: costUsd && (costUsd.meanA > 0 || costUsd.meanB > 0) ? costUsd : null,
    toolCalls,
    discordant: pairs
      .filter((p) => p.a.passed !== p.b.passed)
      .map((p) => ({ caseId: p.id, passedIn: p.a.passed ? ('a' as const) : ('b' as const) })),
    alpha,
    verdict,
    findings,
    warnings,
  };
}

/**
 * Resume las preferencias del juez por pares. Solo cuentan las preferencias firmes (consistentes
 * al intercambiar el orden); las inconsistentes miden el sesgo de posición del juez.
 */
export function summarizePairwise(
  judgeModel: string,
  cases: readonly PairwiseCase[],
  costUsd: number,
): PairwiseSummary {
  const count = (p: PairwisePreference) => cases.filter((c) => c.preferred === p).length;
  const aWins = count('a');
  const bWins = count('b');
  const decisive = aWins + bWins;
  return {
    judgeModel,
    judged: cases.length,
    aWins,
    bWins,
    ties: count('tie'),
    inconsistent: count('inconsistent'),
    bWinRate: decisive === 0 ? null : round(bWins / decisive),
    interval: wilsonInterval(bWins, decisive),
    costUsd: round(costUsd, 6),
    cases,
  };
}

/** Combina los dos órdenes de presentación (A primero / B primero) en una preferencia. */
export function combineOrders(
  aFirst: 'first' | 'second' | 'tie',
  bFirst: 'first' | 'second' | 'tie',
): PairwisePreference {
  const fromAFirst = aFirst === 'first' ? 'a' : aFirst === 'second' ? 'b' : 'tie';
  const fromBFirst = bFirst === 'first' ? 'b' : bFirst === 'second' ? 'a' : 'tie';
  if (fromAFirst === fromBFirst) return fromAFirst;
  // Una preferencia y un empate: preferencia débil, se toma como empate.
  if (fromAFirst === 'tie' || fromBFirst === 'tie') return 'tie';
  return 'inconsistent';
}

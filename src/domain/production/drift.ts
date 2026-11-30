import { verdictOf, type GateResult } from '../shared/gate.js';
import { mean, round } from '../shared/stats.js';
import type { ProductionSample } from './production-sample.js';

/** Umbrales de monitoreo en producción (sección `monitoring:` de la suite). */
export interface MonitoringSpec {
  /** Muestras por ventana: la actual (más recientes) se compara con la anterior. */
  readonly window?: number;
  /** Con menos muestras en la ventana actual no se emite veredicto. */
  readonly minSamples?: number;
  readonly minPassRate?: number;
  /** Caída máxima de pass rate frente a la ventana anterior. */
  readonly maxPassRateDrop?: number;
  /** Caída máxima del score medio de cualquier scorer frente a la ventana anterior. */
  readonly maxScoreDrop?: number;
}

export const DEFAULT_MONITORING = {
  window: 50,
  minSamples: 20,
  minPassRate: 0.9,
  maxPassRateDrop: 0.1,
  maxScoreDrop: 0.15,
} as const satisfies Required<MonitoringSpec>;

export interface WindowStats {
  readonly n: number;
  readonly passRate: number;
  readonly from: string | null;
  readonly to: string | null;
  readonly scorers: readonly { readonly scorer: string; readonly mean: number; readonly n: number }[];
}

export type HealthStatus = 'ok' | 'alert' | 'insufficient_data';

export interface ProductionHealth {
  readonly suite: string;
  readonly status: HealthStatus;
  readonly current: WindowStats;
  readonly previous: WindowStats | null;
  readonly checks: readonly GateResult[];
  /** Pass rate móvil (ventana de `window` muestras) para graficar, de la más antigua a la más reciente. */
  readonly series: readonly { readonly at: string; readonly passRate: number }[];
}

export function windowStats(samples: readonly ProductionSample[]): WindowStats {
  const byScorer = new Map<string, number[]>();
  for (const s of samples) {
    for (const score of s.scores) {
      if (score.skipped === true) continue;
      byScorer.set(score.scorer, [...(byScorer.get(score.scorer) ?? []), score.value]);
    }
  }
  const times = samples.map((s) => s.receivedAt).sort();
  return {
    n: samples.length,
    passRate: samples.length === 0 ? 0 : round(samples.filter((s) => s.passed).length / samples.length),
    from: times[0] ?? null,
    to: times.at(-1) ?? null,
    scorers: [...byScorer.entries()]
      .map(([scorer, values]) => ({ scorer, mean: round(mean(values)), n: values.length }))
      .sort((a, b) => a.scorer.localeCompare(b.scorer)),
  };
}

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

/**
 * Detecta degradación en producción comparando la ventana más reciente con la anterior.
 * Igual que los gates de CI: lo que no se puede medir queda `skipped` y el estado es
 * `insufficient_data`, nunca `ok` por omisión.
 */
export function assessDrift(
  suite: string,
  samples: readonly ProductionSample[],
  spec: MonitoringSpec = {},
): ProductionHealth {
  const cfg = { ...DEFAULT_MONITORING, ...spec };
  const chronological = [...samples].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const currentSamples = chronological.slice(-cfg.window);
  const previousSamples = chronological.slice(-2 * cfg.window, -cfg.window);
  const current = windowStats(currentSamples);
  const previous = previousSamples.length >= cfg.minSamples ? windowStats(previousSamples) : null;
  const enough = current.n >= cfg.minSamples;

  const checks: GateResult[] = [];
  const skip = (gate: string, limit: number, message: string): GateResult => ({
    gate,
    status: 'skipped',
    actual: null,
    limit,
    message,
  });

  checks.push(
    enough
      ? {
          gate: 'min_pass_rate',
          status: current.passRate >= cfg.minPassRate ? 'pass' : 'fail',
          actual: current.passRate,
          limit: cfg.minPassRate,
          message: `${pct(current.passRate)} (mín ${pct(cfg.minPassRate)})`,
        }
      : skip('min_pass_rate', cfg.minPassRate, `${current.n}/${cfg.minSamples} muestras mínimas`),
  );

  if (enough && previous) {
    const drop = round(previous.passRate - current.passRate);
    checks.push({
      gate: 'pass_rate_drop',
      status: drop <= cfg.maxPassRateDrop ? 'pass' : 'fail',
      actual: drop,
      limit: cfg.maxPassRateDrop,
      message: `${pct(previous.passRate)} → ${pct(current.passRate)} (caída máx ${pct(cfg.maxPassRateDrop)})`,
    });
    for (const s of current.scorers) {
      const prev = previous.scorers.find((p) => p.scorer === s.scorer);
      if (!prev) continue;
      const scoreDrop = round(prev.mean - s.mean);
      checks.push({
        gate: `score_drop:${s.scorer}`,
        status: scoreDrop <= cfg.maxScoreDrop ? 'pass' : 'fail',
        actual: scoreDrop,
        limit: cfg.maxScoreDrop,
        message: `${prev.mean.toFixed(3)} → ${s.mean.toFixed(3)} (caída máx ${cfg.maxScoreDrop})`,
      });
    }
  } else {
    checks.push(skip('pass_rate_drop', cfg.maxPassRateDrop, 'sin ventana anterior suficiente'));
  }

  return {
    suite,
    status: !enough ? 'insufficient_data' : verdictOf(checks) === 'fail' ? 'alert' : 'ok',
    current,
    previous,
    checks,
    series: rollingPassRate(chronological, cfg.window),
  };
}

/** Pass rate móvil: un punto por muestra con el promedio de las últimas `window` muestras. */
export function rollingPassRate(
  chronological: readonly ProductionSample[],
  window: number,
): { at: string; passRate: number }[] {
  let passed = 0;
  return chronological.map((s, i) => {
    passed += s.passed ? 1 : 0;
    const leaving = chronological[i - window];
    if (leaving?.passed) passed -= 1;
    return { at: s.receivedAt, passRate: round(passed / Math.min(i + 1, window)) };
  });
}

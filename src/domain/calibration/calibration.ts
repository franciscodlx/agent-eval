import type { ToolCall } from '../agent/agent-output.js';
import { round } from '../shared/stats.js';
import { verdictOf, type GateResult } from '../shared/gate.js';
import type { CalibrationSpec } from '../suite/suite.js';

/**
 * Ejemplo etiquetado por una persona: una respuesta real (o plausible) del agente y el veredicto
 * humano. La etiqueta es binaria a propósito: es lo que los revisores asignan de forma consistente.
 */
export interface CalibrationExample {
  readonly id: string;
  readonly input: string;
  readonly output: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly expected?: string;
  readonly rubric?: string;
  readonly humanPass: boolean;
  /** Por qué la persona decidió así; ayuda a revisar los desacuerdos. */
  readonly note?: string;
}

export interface LabeledVerdict {
  readonly exampleId: string;
  readonly humanPass: boolean;
  readonly judgePass: boolean;
  readonly judgeScore: number;
  readonly reason: string;
}

export interface AgreementMetrics {
  readonly n: number;
  /** Fracción de ejemplos donde juez y humano coinciden. */
  readonly agreement: number;
  /** Kappa de Cohen; null si no se puede calcular (p. ej. todas las etiquetas iguales en ambos). */
  readonly kappa: number | null;
  readonly truePass: number;
  readonly trueFail: number;
  /** El juez aprueba algo que un humano reprobó: el error que deja pasar regresiones. */
  readonly falsePass: number;
  /** El juez reprueba algo bueno: ruido que bloquea el CI sin motivo. */
  readonly falseFail: number;
  /** falsePass / reprobados por humanos; null si no hay reprobados humanos. */
  readonly falsePassRate: number | null;
  readonly falseFailRate: number | null;
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : round(num / den));

export function computeAgreement(verdicts: readonly LabeledVerdict[]): AgreementMetrics {
  const count = (human: boolean, judge: boolean): number =>
    verdicts.filter((v) => v.humanPass === human && v.judgePass === judge).length;
  const truePass = count(true, true);
  const trueFail = count(false, false);
  const falsePass = count(false, true);
  const falseFail = count(true, false);
  const n = verdicts.length;

  const po = n === 0 ? 0 : (truePass + trueFail) / n;
  // Acuerdo esperado por azar según las proporciones marginales de cada evaluador.
  const humanYes = (truePass + falseFail) / (n || 1);
  const judgeYes = (truePass + falsePass) / (n || 1);
  const pe = humanYes * judgeYes + (1 - humanYes) * (1 - judgeYes);
  const kappa = n === 0 || pe === 1 ? null : round((po - pe) / (1 - pe));

  return {
    n,
    agreement: round(po),
    kappa,
    truePass,
    trueFail,
    falsePass,
    falseFail,
    falsePassRate: ratio(falsePass, falsePass + trueFail),
    falseFailRate: ratio(falseFail, falseFail + truePass),
  };
}

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

/** Aplica los umbrales de la suite. Lo que no se puede medir queda `skipped`, nunca `pass`. */
export function calibrationGates(
  metrics: AgreementMetrics,
  spec: CalibrationSpec,
): { verdict: 'pass' | 'fail'; gates: GateResult[] } {
  const gates: GateResult[] = [];
  const lower = (
    gate: string,
    actual: number | null,
    limit: number | undefined,
    fmt: (n: number) => string,
  ) => {
    if (limit === undefined) return;
    if (actual === null) {
      gates.push({ gate, status: 'skipped', actual, limit, message: 'no calculable con estos datos' });
      return;
    }
    gates.push({
      gate,
      status: actual >= limit ? 'pass' : 'fail',
      actual,
      limit,
      message: `${fmt(actual)} (mín ${fmt(limit)})`,
    });
  };

  lower('min_agreement', metrics.agreement, spec.minAgreement, pct);
  lower('min_kappa', metrics.kappa, spec.minKappa, (n) => n.toFixed(2));
  if (spec.maxFalsePassRate !== undefined) {
    const actual = metrics.falsePassRate;
    gates.push(
      actual === null
        ? {
            gate: 'max_false_pass_rate',
            status: 'skipped',
            actual,
            limit: spec.maxFalsePassRate,
            message: 'no hay ejemplos reprobados por humanos',
          }
        : {
            gate: 'max_false_pass_rate',
            status: actual <= spec.maxFalsePassRate ? 'pass' : 'fail',
            actual,
            limit: spec.maxFalsePassRate,
            message: `${pct(actual)} (máx ${pct(spec.maxFalsePassRate)})`,
          },
    );
  }
  return { verdict: verdictOf(gates), gates };
}

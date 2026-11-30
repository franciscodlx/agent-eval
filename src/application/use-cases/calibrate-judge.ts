import {
  calibrationGates,
  computeAgreement,
  type AgreementMetrics,
  type CalibrationExample,
  type LabeledVerdict,
} from '../../domain/calibration/calibration.js';
import { emptyUsage } from '../../domain/agent/agent-output.js';
import type { RunMode } from '../../domain/run/eval-run.js';
import { DomainError } from '../../domain/shared/errors.js';
import type { GateResult } from '../../domain/shared/gate.js';
import { scorerName } from '../../domain/suite/suite.js';
import type { Judge } from '../ports/judge.js';
import type { SuiteRepository } from '../ports/repositories.js';
import type { Telemetry } from '../ports/telemetry.js';
import { mapWithConcurrency } from '../shared/concurrency.js';
import type { ScorerFactory } from '../scoring/scorer-factory.js';
import type { Scorer } from '../scoring/scorer.js';

export interface ScorerCalibration {
  readonly scorer: string;
  readonly metrics: AgreementMetrics;
  readonly gates: readonly GateResult[];
  readonly verdict: 'pass' | 'fail';
  /** Ejemplos donde juez y humano no coinciden: lo primero que hay que revisar. */
  readonly disagreements: readonly (LabeledVerdict & { readonly note?: string })[];
  /** Ejemplos que el juez no pudo evaluar (excluidos de las métricas). */
  readonly errors: readonly { readonly exampleId: string; readonly error: string }[];
}

export interface CalibrationReport {
  readonly suite: string;
  readonly mode: RunMode;
  readonly judgeModel: string;
  readonly examples: number;
  readonly verdict: 'pass' | 'fail';
  readonly scorers: readonly ScorerCalibration[];
  readonly warnings: readonly string[];
}

export interface CalibrateJudgeDeps {
  readonly suites: SuiteRepository;
  readonly scorers: ScorerFactory;
  readonly judge: Judge;
  readonly telemetry: Telemetry;
  readonly mode: RunMode;
}

const CONCURRENCY = 4;

/**
 * Meta-evaluación: ¿el juez LLM coincide con criterio humano? Se corre cada vez que cambia la
 * rúbrica, el prompt del juez o su modelo. Un juez no calibrado convierte los gates en ruido.
 */
export class CalibrateJudge {
  constructor(private readonly deps: CalibrateJudgeDeps) {}

  async execute(suiteName: string): Promise<CalibrationReport> {
    const { suites, scorers, judge, mode } = this.deps;
    const suite = await suites.get(suiteName);
    if (!suite.calibration) {
      throw new DomainError(`La suite '${suite.name}' no declara 'calibration'`, 'no_calibration');
    }
    const judgeSpecs = suite.scorers.filter((s) => s.type === 'llm_judge');
    if (judgeSpecs.length === 0) {
      throw new DomainError(`La suite '${suite.name}' no tiene scorers llm_judge`, 'no_judge');
    }
    const examples = await suites.loadCalibration(suite);
    const spec = suite.calibration;

    const results: ScorerCalibration[] = [];
    for (const judgeSpec of judgeSpecs) {
      const scorer = scorers.build(judgeSpec);
      const outcomes = await mapWithConcurrency(examples, CONCURRENCY, (e) => this.judgeOne(scorer, e));
      const verdicts = outcomes.filter((o): o is LabeledVerdict => 'judgePass' in o);
      const metrics = computeAgreement(verdicts);
      const notes = new Map(examples.map((e) => [e.id, e.note]));
      results.push({
        scorer: scorerName(judgeSpec),
        metrics,
        ...calibrationGates(metrics, spec),
        disagreements: verdicts
          .filter((v) => v.humanPass !== v.judgePass)
          .map((v) => {
            const note = notes.get(v.exampleId);
            return note === undefined ? v : { ...v, note };
          }),
        errors: outcomes.filter((o): o is { exampleId: string; error: string } => 'error' in o),
      });
    }

    const warnings: string[] = [];
    if (mode === 'offline') {
      warnings.push(
        `Modo offline: se está calibrando el juez heurístico (${judge.model}), no a Claude. ` +
          'Sirve para validar el pipeline; la calibración que importa es la de modo live.',
      );
    }
    const humanFails = examples.filter((e) => !e.humanPass).length;
    if (humanFails < 5 || examples.length - humanFails < 5) {
      warnings.push(
        'Hay menos de 5 ejemplos de alguna clase (aprobado/reprobado): las métricas son poco estables.',
      );
    }
    for (const r of results) {
      if (r.errors.length > 0)
        warnings.push(`${r.scorer}: ${r.errors.length} ejemplo(s) con error del juez.`);
    }

    return {
      suite: suite.name,
      mode,
      judgeModel: judge.model,
      examples: examples.length,
      verdict: results.some((r) => r.verdict === 'fail') ? 'fail' : 'pass',
      scorers: results,
      warnings,
    };
  }

  private judgeOne(
    scorer: Scorer,
    e: CalibrationExample,
  ): Promise<LabeledVerdict | { exampleId: string; error: string }> {
    return this.deps.telemetry.rootSpan(
      'eval.calibration',
      { 'eval.calibration.example': e.id, 'eval.scorer': scorer.name, 'eval.human_pass': e.humanPass },
      async (span) => {
        try {
          const score = await scorer.score({
            evalCase: {
              id: e.id,
              input: e.input,
              ...(e.expected !== undefined && { expected: e.expected }),
              ...(e.rubric !== undefined && { rubric: e.rubric }),
            },
            output: { text: e.output, toolCalls: e.toolCalls ?? [], usage: emptyUsage, costUsd: 0 },
            latencyMs: 0,
          });
          span.setAttributes({ 'eval.judge_pass': score.passed, 'eval.agree': score.passed === e.humanPass });
          return {
            exampleId: e.id,
            humanPass: e.humanPass,
            judgePass: score.passed,
            judgeScore: score.value,
            reason: score.reason,
          };
        } catch (error) {
          span.recordError(error);
          return { exampleId: e.id, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );
  }
}

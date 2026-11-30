import type { AgentOutput } from '../../domain/agent/agent-output.js';
import type { EvalCase } from '../../domain/dataset/eval-case.js';
import type { Score } from '../../domain/scoring/score.js';

export interface ScoringContext {
  readonly evalCase: EvalCase;
  readonly output: AgentOutput;
  readonly latencyMs: number;
}

export interface Scorer {
  readonly name: string;
  /** Scorers que solo necesitan input+output (sirven para evaluar tráfico de producción). */
  readonly reusableOnline: boolean;
  score(ctx: ScoringContext): Promise<Score>;
}

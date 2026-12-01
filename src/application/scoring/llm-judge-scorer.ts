import { clamp01, type Score } from '../../domain/scoring/score.js';
import type { Judge } from '../ports/judge.js';
import type { Telemetry } from '../ports/telemetry.js';
import type { Scorer, ScoringContext } from './scorer.js';

/** LLM-as-judge: combina la rúbrica general de la suite con los criterios propios del caso. */
export class LlmJudgeScorer implements Scorer {
  readonly reusableOnline = true;

  constructor(
    readonly name: string,
    private readonly rubric: string,
    private readonly threshold: number,
    private readonly judge: Judge,
    private readonly telemetry: Telemetry,
  ) {}

  async score({ evalCase, output }: ScoringContext): Promise<Score> {
    const rubric = evalCase.rubric
      ? `${this.rubric}\n\nCriterios de este caso:\n${evalCase.rubric}`
      : this.rubric;
    return this.telemetry.span(
      'eval.judge',
      { 'eval.scorer': this.name, 'gen_ai.request.model': this.judge.model },
      async (span) => {
        const turns = output.transcript ?? [];
        const verdict = await this.judge.evaluate({
          rubric,
          // En una conversación se juzga la última respuesta, con el resto como contexto.
          input: turns.at(-1)?.user ?? evalCase.input,
          ...(turns.length > 1 && {
            history: turns.slice(0, -1).map(({ user, assistant }) => ({ user, assistant })),
          }),
          output: output.text,
          toolCalls: output.toolCalls,
          ...(evalCase.expected !== undefined && { expected: evalCase.expected }),
        });
        const value = clamp01(verdict.score);
        span.setAttributes({ 'eval.score': value, 'eval.judge.cost_usd': verdict.costUsd });
        return { scorer: this.name, value, passed: value >= this.threshold, reason: verdict.reasoning };
      },
    );
  }
}

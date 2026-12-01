import { scoreConversation } from '../../domain/conversation/conversation.js';
import {
  scoreContains,
  scoreExactMatch,
  scoreLatency,
  scoreRegex,
  scoreToolCalls,
  scoreTrajectory,
} from '../../domain/scoring/deterministic.js';
import { DEFAULT_JUDGE_THRESHOLD, scorerName, type ScorerSpec } from '../../domain/suite/suite.js';
import type { Judge } from '../ports/judge.js';
import type { Telemetry } from '../ports/telemetry.js';
import { LlmJudgeScorer } from './llm-judge-scorer.js';
import type { Scorer } from './scorer.js';

const sync = (name: string, reusableOnline: boolean, fn: Scorer['score']): Scorer => ({
  name,
  reusableOnline,
  score: fn,
});

/** Traduce la configuración declarativa de la suite a scorers ejecutables. */
export class ScorerFactory {
  constructor(
    private readonly judge: Judge,
    private readonly telemetry: Telemetry,
  ) {}

  build(spec: ScorerSpec): Scorer {
    const name = scorerName(spec);
    switch (spec.type) {
      case 'contains':
        return sync(name, true, ({ evalCase, output }) =>
          Promise.resolve(scoreContains(name, evalCase, output)),
        );
      case 'tool_calls':
        return sync(name, false, ({ evalCase, output }) =>
          Promise.resolve(scoreToolCalls(name, evalCase, output)),
        );
      case 'conversation':
        return sync(name, false, ({ evalCase, output }) =>
          Promise.resolve(scoreConversation(name, evalCase, output)),
        );
      case 'trajectory':
        return sync(name, false, ({ evalCase, output }) =>
          Promise.resolve(scoreTrajectory(name, evalCase, output)),
        );
      case 'exact_match':
        return sync(name, false, ({ evalCase, output }) =>
          Promise.resolve(scoreExactMatch(name, evalCase, output)),
        );
      case 'regex':
        return sync(name, true, ({ output }) =>
          Promise.resolve(scoreRegex(name, spec.pattern, output, spec.mode)),
        );
      case 'latency':
        return sync(name, true, ({ latencyMs }) =>
          Promise.resolve(scoreLatency(name, latencyMs, spec.maxMs)),
        );
      case 'llm_judge':
        return new LlmJudgeScorer(
          name,
          spec.rubric,
          spec.threshold ?? DEFAULT_JUDGE_THRESHOLD,
          this.judge,
          this.telemetry,
        );
    }
  }

  buildAll(specs: readonly ScorerSpec[]): Scorer[] {
    return specs.map((s) => this.build(s));
  }
}

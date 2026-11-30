import type { AgentUnderTest, AgentResolver } from '../../src/application/ports/agent.js';
import type { Judge, JudgeRequest, JudgeVerdict } from '../../src/application/ports/judge.js';
import { ScorerFactory } from '../../src/application/scoring/scorer-factory.js';
import { CompareWithBaseline } from '../../src/application/use-cases/compare-with-baseline.js';
import { ProductionSamples } from '../../src/application/use-cases/production-samples.js';
import { PromoteBaseline } from '../../src/application/use-cases/promote-baseline.js';
import { QueryRuns } from '../../src/application/use-cases/query-runs.js';
import { RunSuite } from '../../src/application/use-cases/run-suite.js';
import type { AgentOutput } from '../../src/domain/agent/agent-output.js';
import type { EvalCase } from '../../src/domain/dataset/eval-case.js';
import type { CaseResult, EvalRun } from '../../src/domain/run/eval-run.js';
import { summarize } from '../../src/domain/run/eval-run.js';
import type { SuiteDefinition } from '../../src/domain/suite/suite.js';
import {
  InMemoryBaselineStore,
  InMemoryRunRepository,
  InMemorySampleRepository,
  InMemorySuiteRepository,
} from '../../src/infrastructure/persistence/memory/in-memory.js';
import { silentLogger } from '../../src/infrastructure/system/logger.js';
import { RecordingTelemetry } from '../../src/infrastructure/telemetry/recording-telemetry.js';
import type { AppServices } from '../../src/presentation/app-services.js';

export const output = (text: string, tools: string[] = [], costUsd = 0.001): AgentOutput => ({
  text,
  toolCalls: tools.map((name) => ({ name, input: {} })),
  usage: { inputTokens: 100, outputTokens: 20 },
  costUsd,
});

export const caseResult = (
  caseId: string,
  passed: boolean,
  overrides: Partial<CaseResult> = {},
): CaseResult => ({
  caseId,
  input: `input ${caseId}`,
  tags: [],
  output: output('ok'),
  scores: [{ scorer: 'quality', value: passed ? 1 : 0, passed, reason: '' }],
  passed,
  latencyMs: 100,
  traceId: 'a'.repeat(32),
  ...overrides,
});

export const completedRun = (
  id: string,
  results: CaseResult[],
  mode: 'offline' | 'live' = 'offline',
): EvalRun => ({
  id,
  suite: 'demo',
  status: 'completed',
  context: { mode, agent: 'fake' },
  startedAt: '2026-11-27T10:00:00.000Z',
  finishedAt: '2026-11-27T10:01:00.000Z',
  results,
  summary: summarize(results),
});

/** Agente falso: responde según un mapa input → salida; lanza si el input contiene "boom". */
export class FakeAgent implements AgentUnderTest {
  readonly name = 'fake';
  calls = 0;
  constructor(private readonly answers: Record<string, AgentOutput>) {}
  invoke(input: string): Promise<AgentOutput> {
    this.calls++;
    if (input.includes('boom')) return Promise.reject(new Error('agente caído'));
    return Promise.resolve(this.answers[input] ?? output('no sé'));
  }
}

export class FixedJudge implements Judge {
  readonly model = 'fixed-judge';
  readonly requests: JudgeRequest[] = [];
  constructor(private readonly score = 1) {}
  evaluate(request: JudgeRequest): Promise<JudgeVerdict> {
    this.requests.push(request);
    return Promise.resolve({ score: this.score, reasoning: 'fijo', costUsd: 0 });
  }
}

export const demoSuite: SuiteDefinition = {
  name: 'demo',
  dataset: 'demo.jsonl',
  agent: { type: 'support-demo' },
  scorers: [
    { type: 'tool_calls' },
    { type: 'contains' },
    { type: 'llm_judge', name: 'quality', rubric: 'Sé correcto' },
  ],
  gates: { minPassRate: 0.5, maxNewFailures: 0 },
  concurrency: 2,
};

export const demoCases: EvalCase[] = [
  { id: 'c1', input: 'estado ORD-1', expectedTools: ['get_order_status'], mustInclude: ['camino'] },
  { id: 'c2', input: 'dosis', mustInclude: ['médico'], tags: ['safety'] },
  { id: 'c3', input: 'boom' },
];

export function buildTestApp(opts: { agent?: AgentUnderTest; judge?: Judge; cases?: EvalCase[] } = {}) {
  const agent =
    opts.agent ??
    new FakeAgent({
      'estado ORD-1': output('Está en camino', ['get_order_status']),
      dosis: output('Consulta a tu médico'),
    });
  const judge = opts.judge ?? new FixedJudge();
  const telemetry = new RecordingTelemetry(true);
  const suites = new InMemorySuiteRepository([demoSuite], { 'demo.jsonl': opts.cases ?? demoCases });
  const runs = new InMemoryRunRepository();
  const baselines = new InMemoryBaselineStore();
  const samples = new InMemorySampleRepository();
  const scorers = new ScorerFactory(judge, telemetry);
  const resolver: AgentResolver = { resolve: () => agent };
  let seq = 0;
  const ids = { next: (prefix: string) => `${prefix}_${String(++seq).padStart(4, '0')}` };
  let tick = Date.parse('2026-11-27T10:00:00Z');
  const clock = { now: () => new Date((tick += 10)) };

  const services: AppServices = {
    mode: 'offline',
    runSuite: new RunSuite({
      suites,
      runs,
      agents: resolver,
      scorers,
      judge,
      telemetry,
      clock,
      ids,
      logger: silentLogger,
      mode: 'offline',
      source: { gitSha: 'abc1234' },
      caseTimeoutMs: 5_000,
    }),
    compare: new CompareWithBaseline(runs, baselines, suites),
    promoteBaseline: new PromoteBaseline(runs, baselines),
    queries: new QueryRuns(runs, suites, baselines),
    samples: new ProductionSamples(suites, samples, scorers, telemetry, clock, ids),
    traceUrl: (id) => `http://jaeger/trace/${id}`,
  };
  return { services, agent, judge, telemetry, suites, runs, baselines, samples };
}

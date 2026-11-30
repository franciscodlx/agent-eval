import type { ToolCall } from '../../domain/agent/agent-output.js';
import { emptyUsage } from '../../domain/agent/agent-output.js';
import type { EvalCase } from '../../domain/dataset/eval-case.js';
import type { ProductionSample } from '../../domain/production/production-sample.js';
import { isCasePassed } from '../../domain/run/eval-run.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import type { EvalMetrics } from '../ports/metrics.js';
import type { SampleRepository, SuiteRepository } from '../ports/repositories.js';
import type { Clock, IdGenerator } from '../ports/system.js';
import type { Telemetry } from '../ports/telemetry.js';
import type { ScorerFactory } from '../scoring/scorer-factory.js';

export interface IncomingSample {
  readonly suite: string;
  readonly input: string;
  readonly output: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly traceId?: string;
  readonly latencyMs?: number;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface PromoteSampleInput {
  readonly sampleId: string;
  /** Respuesta correcta según quien revisa; si falta, el caso queda solo con rúbrica. */
  readonly expected?: string;
  readonly rubric?: string;
  readonly mustInclude?: readonly string[];
}

/**
 * Evaluación "después de producción": puntúa tráfico real con los scorers de la suite que no
 * necesitan expectativas (juez, contains, regex, latencia) y permite convertir fallos en casos.
 */
export class ProductionSamples {
  constructor(
    private readonly suites: SuiteRepository,
    private readonly samples: SampleRepository,
    private readonly scorers: ScorerFactory,
    private readonly telemetry: Telemetry,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: EvalMetrics,
  ) {}

  async evaluate(incoming: IncomingSample): Promise<ProductionSample> {
    const suite = await this.suites.get(incoming.suite);
    const online = this.scorers.buildAll(suite.scorers).filter((s) => s.reusableOnline);
    const evalCase: EvalCase = { id: 'production', input: incoming.input };
    const output = {
      text: incoming.output,
      toolCalls: incoming.toolCalls ?? [],
      usage: emptyUsage,
      costUsd: 0,
    };

    const scores = await this.telemetry.rootSpan(
      'eval.online',
      { 'eval.suite': suite.name, 'eval.production.trace_id': incoming.traceId },
      () => Promise.all(online.map((s) => s.score({ evalCase, output, latencyMs: incoming.latencyMs ?? 0 }))),
    );

    const sample: ProductionSample = {
      id: this.ids.next('smp'),
      suite: suite.name,
      input: incoming.input,
      output: incoming.output,
      toolCalls: incoming.toolCalls ?? [],
      ...(incoming.traceId !== undefined && { traceId: incoming.traceId }),
      metadata: incoming.metadata ?? {},
      receivedAt: this.clock.now().toISOString(),
      scores,
      passed: isCasePassed(scores),
    };
    await this.samples.save(sample);
    this.metrics.onlineSampleEvaluated({ suite: suite.name, passed: sample.passed, scores });
    return sample;
  }

  list(filter?: { suite?: string; limit?: number }): Promise<ProductionSample[]> {
    return this.samples.list(filter);
  }

  /** Convierte una interacción real en un caso de regresión permanente del dataset. */
  async promote(input: PromoteSampleInput): Promise<EvalCase> {
    const sample = await this.samples.findById(input.sampleId);
    if (!sample) throw new NotFoundError('Muestra', input.sampleId);
    if (sample.promotedCaseId) {
      throw new DomainError(`La muestra ya se promovió como '${sample.promotedCaseId}'`, 'already_promoted');
    }
    const suite = await this.suites.get(sample.suite);
    const normalize = (t: string): string => t.trim().toLowerCase().replace(/\s+/g, ' ');
    const existing = (await this.suites.loadDataset(suite)).cases.find(
      (c) => normalize(c.input) === normalize(sample.input),
    );
    if (existing) {
      throw new DomainError(`El dataset ya tiene un caso con ese input: '${existing.id}'`, 'duplicate_input');
    }
    const evalCase: EvalCase = {
      id: `prod-${sample.id}`,
      input: sample.input,
      ...(input.expected !== undefined && { expected: input.expected }),
      ...(input.rubric !== undefined && { rubric: input.rubric }),
      ...(input.mustInclude !== undefined && { mustInclude: input.mustInclude }),
      tags: ['from-production'],
    };
    await this.suites.appendCase(suite, evalCase);
    await this.samples.save({ ...sample, promotedCaseId: evalCase.id });
    return evalCase;
  }
}

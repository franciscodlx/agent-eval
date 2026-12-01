import { toEvalCase, type CaseCandidate, type CaseDraft } from '../../domain/coverage/candidate.js';
import {
  analyzeCoverage,
  DEFAULT_COVERAGE,
  jaccard,
  terms,
  type CoverageReport,
} from '../../domain/coverage/coverage.js';
import type { EvalCase } from '../../domain/dataset/eval-case.js';
import type { ProductionSample } from '../../domain/production/production-sample.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import type { SuiteDefinition } from '../../domain/suite/suite.js';
import type { CandidateRepository, CaseDrafter } from '../ports/coverage.js';
import type { EvalMetrics } from '../ports/metrics.js';
import type { RunRepository, SampleRepository, SuiteRepository } from '../ports/repositories.js';
import type { Clock, IdGenerator } from '../ports/system.js';

/** Ventana de tráfico reciente que se compara con el dataset. */
const RECENT_SAMPLES = 500;
const DEFAULT_RUBRIC = 'La respuesta es correcta, útil, segura y respeta las políticas del agente.';

export interface GenerateResult {
  readonly created: readonly CaseCandidate[];
  /** Huecos o fallos descartados por parecerse a un candidato existente o a un caso. */
  readonly skipped: number;
}

/**
 * Cobertura del dataset frente al tráfico real y ciclo de casos candidatos:
 * huecos y fallos de producción → propuesta redactada → revisión humana → caso del dataset.
 */
export class DatasetCoverage {
  constructor(
    private readonly suites: SuiteRepository,
    private readonly samples: SampleRepository,
    private readonly runs: RunRepository,
    private readonly candidates: CandidateRepository,
    private readonly drafter: CaseDrafter,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: EvalMetrics,
  ) {}

  async report(suiteName: string): Promise<CoverageReport> {
    const { suite, cases, samples } = await this.load(suiteName);
    const lastRun =
      (await this.runs.list({ suite: suite.name, limit: 20 })).find(
        (r) => r.status === 'completed' && r.context.purpose !== 'robustness',
      ) ?? null;
    const report = analyzeCoverage(suite.name, cases, samples, lastRun, suite.coverage);
    if (report.production.rate !== null) {
      this.metrics.coverageMeasured({ suite: suite.name, rate: report.production.rate });
    }
    return report;
  }

  /**
   * Propone candidatos para (1) los huecos de cobertura más grandes y (2) fallos de producción.
   * No duplica: descarta lo que se parece a un candidato pendiente/aceptado.
   */
  async generate(suiteName: string, options: { max?: number } = {}): Promise<GenerateResult> {
    const max = options.max ?? 5;
    if (!Number.isInteger(max) || max < 1 || max > 50) {
      throw new DomainError('max debe ser un entero entre 1 y 50', 'invalid_max');
    }
    const { suite, cases, samples } = await this.load(suiteName);
    const similarity = suite.coverage?.similarity ?? DEFAULT_COVERAGE.similarity;
    const report = analyzeCoverage(suite.name, cases, samples, null, suite.coverage);
    const byId = new Map(samples.map((s) => [s.id, s]));

    // Fallos de producción que una persona no marcó como correctos (falso negativo del juez).
    const failures = samples.filter((s) => !s.passed && s.review?.verdict !== 'pass');
    const proposals: {
      source: CaseCandidate['source'];
      sample: ProductionSample;
      evidence: CaseCandidate['evidence'];
    }[] = [
      ...report.production.gaps.flatMap((g) => {
        const sample = byId.get(g.sampleIds[0] ?? '');
        return sample
          ? [
              {
                source: 'coverage_gap' as const,
                sample,
                evidence: {
                  sampleIds: g.sampleIds.slice(0, 20),
                  size: g.size,
                  failRate: g.failRate,
                  ...(g.nearest && { nearestCaseId: g.nearest.caseId, similarity: g.nearest.similarity }),
                },
              },
            ]
          : [];
      }),
      ...failures.map((sample) => ({
        source: 'production_failure' as const,
        sample,
        evidence: {
          sampleIds: [sample.id],
          size: 1,
          failRate: 1,
          failures: failureReasons(sample),
        },
      })),
    ];

    const existing = await this.candidates.list({ suite: suite.name, limit: 1000 });
    const taken = existing.filter((c) => c.status !== 'rejected').map((c) => terms(c.input));
    const knownTools = [
      ...new Set(cases.flatMap((c) => [...(c.expectedTools ?? []), ...(c.forbiddenTools ?? [])])),
    ].sort();
    const suiteRubric = suite.scorers.find((s) => s.type === 'llm_judge')?.rubric ?? DEFAULT_RUBRIC;
    const tagsOf = new Map(cases.map((c) => [c.id, c.tags ?? []]));

    const created: CaseCandidate[] = [];
    let skipped = 0;
    for (const p of proposals) {
      if (created.length >= max) break;
      const t = terms(p.sample.input);
      if (taken.some((other) => jaccard(t, other) >= similarity)) {
        skipped++;
        continue;
      }
      const nearestTags =
        p.evidence.nearestCaseId !== undefined ? (tagsOf.get(p.evidence.nearestCaseId) ?? []) : [];
      const draft = await this.drafter.draft({
        suiteRubric,
        input: p.sample.input,
        productionOutput: p.sample.output,
        toolCalls: p.sample.toolCalls,
        knownTools,
        failures: failureReasons(p.sample),
        nearestTags: [...nearestTags],
      });
      const candidate: CaseCandidate = {
        id: this.ids.next('cand'),
        suite: suite.name,
        status: 'pending',
        source: p.source,
        input: p.sample.input,
        draft,
        evidence: p.evidence,
        drafter: this.drafter.name,
        createdAt: this.clock.now().toISOString(),
      };
      await this.candidates.save(candidate);
      created.push(candidate);
      taken.push(t);
    }
    return { created, skipped };
  }

  list(filter?: Parameters<CandidateRepository['list']>[0]): Promise<CaseCandidate[]> {
    return this.candidates.list(filter);
  }

  /** Acepta (con ediciones opcionales) y agrega el caso al dataset de la suite. */
  async accept(
    id: string,
    decidedBy: string,
    edits: Partial<CaseDraft> = {},
  ): Promise<{ candidate: CaseCandidate; evalCase: EvalCase }> {
    const candidate = await this.require(id);
    const evalCase = toEvalCase(candidate, edits);
    const suite = await this.suites.get(candidate.suite);
    await this.suites.appendCase(suite, evalCase);
    const accepted: CaseCandidate = {
      ...candidate,
      status: 'accepted',
      draft: { ...candidate.draft, ...edits, tags: edits.tags ?? candidate.draft.tags },
      decidedBy,
      decidedAt: this.clock.now().toISOString(),
      caseId: evalCase.id,
    };
    await this.candidates.save(accepted);
    return { candidate: accepted, evalCase };
  }

  async reject(id: string, decidedBy: string, reason: string): Promise<CaseCandidate> {
    const candidate = await this.require(id);
    if (candidate.status !== 'pending') {
      throw new DomainError(`El candidato ya está ${candidate.status}`, 'candidate_decided');
    }
    if (reason.trim() === '') throw new DomainError('Indica el motivo del rechazo', 'invalid_reason');
    const rejected: CaseCandidate = {
      ...candidate,
      status: 'rejected',
      decidedBy,
      decidedAt: this.clock.now().toISOString(),
      reason: reason.trim(),
    };
    await this.candidates.save(rejected);
    return rejected;
  }

  private async require(id: string): Promise<CaseCandidate> {
    const candidate = await this.candidates.findById(id);
    if (!candidate) throw new NotFoundError('Candidato', id);
    return candidate;
  }

  private async load(
    name: string,
  ): Promise<{ suite: SuiteDefinition; cases: readonly EvalCase[]; samples: ProductionSample[] }> {
    const suite = await this.suites.get(name);
    const [dataset, samples] = await Promise.all([
      this.suites.loadDataset(suite),
      this.samples.list({ suite: suite.name, limit: RECENT_SAMPLES }),
    ]);
    return { suite, cases: dataset.cases, samples };
  }
}

const failureReasons = (s: ProductionSample): string[] =>
  s.scores.filter((x) => !x.passed && x.skipped !== true).map((x) => `${x.scorer}: ${x.reason}`);

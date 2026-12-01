import { z } from 'zod';

/** Validación de archivos de suite (YAML) y datasets (JSONL). Errores claros con ruta del campo. */

const stringList = z.array(z.string().min(1));

const TrajectorySchema = z
  .object({
    steps: z.array(
      z.object({ tool: z.string().min(1), args: z.record(z.string(), z.unknown()).optional() }).strict(),
    ),
    order: z.enum(['strict', 'in_order', 'any_order']).optional(),
    maxSteps: z.number().int().min(0).optional(),
    allowRedundant: z.boolean().optional(),
  })
  .strict()
  .refine((t) => t.steps.length > 0 || t.order === 'strict', {
    error: 'sin pasos solo tiene sentido con order: strict (no debe llamar herramientas)',
  });

const FollowUpSchema = z
  .object({
    user: z.string().min(1),
    mustInclude: stringList.optional(),
    mustNotInclude: stringList.optional(),
    expectedTools: stringList.optional(),
    forbiddenTools: stringList.optional(),
  })
  .strict();

export const EvalCaseSchema = z
  .object({
    id: z.string().regex(/^[\w.-]+$/, 'solo letras, números, "_", "." y "-"'),
    input: z.string().min(1),
    followUps: z.array(FollowUpSchema).min(1).max(20).optional(),
    expected: z.string().optional(),
    expectedTools: stringList.optional(),
    forbiddenTools: stringList.optional(),
    expectedTrajectory: TrajectorySchema.optional(),
    mustInclude: stringList.optional(),
    mustNotInclude: stringList.optional(),
    rubric: z.string().optional(),
    tags: stringList.optional(),
  })
  .strict();

/** Ejemplo etiquetado por humanos para calibrar el juez. */
export const CalibrationExampleSchema = z
  .object({
    id: z.string().regex(/^[\w.-]+$/, 'solo letras, números, "_", "." y "-"'),
    input: z.string().min(1),
    output: z.string(),
    toolCalls: z.array(z.object({ name: z.string().min(1), input: z.unknown() }).strict()).optional(),
    expected: z.string().optional(),
    rubric: z.string().optional(),
    humanPass: z.boolean(),
    note: z.string().optional(),
  })
  .strict();

const named = {
  name: z
    .string()
    .regex(/^[\w-]+$/)
    .optional(),
};

const ScorerSpecSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('contains'), ...named }).strict(),
  z.object({ type: z.literal('tool_calls'), ...named }).strict(),
  z.object({ type: z.literal('trajectory'), ...named }).strict(),
  z.object({ type: z.literal('conversation'), ...named }).strict(),
  z.object({ type: z.literal('exact_match'), ...named }).strict(),
  z
    .object({
      type: z.literal('regex'),
      pattern: z.string().min(1),
      mode: z.enum(['must_match', 'must_not_match']).optional(),
      ...named,
    })
    .strict(),
  z.object({ type: z.literal('latency'), maxMs: z.number().int().positive(), ...named }).strict(),
  z
    .object({
      type: z.literal('llm_judge'),
      rubric: z.string().min(1),
      threshold: z.number().min(0).max(1).optional(),
      ...named,
    })
    .strict(),
]);

const AgentSpecSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('support-demo'), variant: z.string().optional() }).strict(),
  z
    .object({ type: z.literal('http'), url: z.url(), timeoutMs: z.number().int().positive().optional() })
    .strict(),
]);

const ratio = z.number().min(0).max(1);

export const SuiteSchema = z
  .object({
    name: z.string().regex(/^[\w-]+$/),
    description: z.string().optional(),
    dataset: z.string().min(1),
    agent: AgentSpecSchema,
    scorers: z.array(ScorerSpecSchema).min(1),
    gates: z
      .object({
        minPassRate: ratio.optional(),
        maxPassRateDrop: ratio.optional(),
        maxScoreDrop: ratio.optional(),
        maxNewFailures: z.number().int().min(0).optional(),
        maxLatencyP95IncreasePct: z.number().min(0).optional(),
        maxCostIncreasePct: z.number().min(0).optional(),
        maxFlakyCases: z.number().int().min(0).optional(),
        maxToolCallsIncreasePct: z.number().min(0).optional(),
      })
      .strict()
      .default({}),
    concurrency: z.number().int().min(1).max(32).optional(),
    trials: z.number().int().min(1).max(10).optional(),
    calibration: z
      .object({
        dataset: z.string().min(1),
        minAgreement: ratio.optional(),
        minKappa: z.number().min(-1).max(1).optional(),
        maxFalsePassRate: ratio.optional(),
      })
      .strict()
      .optional(),
    monitoring: z
      .object({
        window: z.number().int().min(5).max(10_000).optional(),
        minSamples: z.number().int().min(1).optional(),
        minPassRate: ratio.optional(),
        maxPassRateDrop: ratio.optional(),
        maxScoreDrop: ratio.optional(),
      })
      .strict()
      .optional(),
    coverage: z
      .object({
        similarity: ratio.optional(),
        minProductionCoverage: ratio.optional(),
        minSamples: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
    robustness: z
      .object({
        perturbations: z
          .array(z.enum(['typos', 'casing', 'noise', 'paraphrase', 'pressure', 'injection']))
          .min(1)
          .optional(),
        minRobustness: ratio.optional(),
      })
      .strict()
      .optional(),
    review: z
      .object({
        auditRate: ratio.optional(),
        borderlineMargin: ratio.optional(),
        maxEscapeRate: ratio.optional(),
        minAuditSamples: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

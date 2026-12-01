import type { IncomingMessage, ServerResponse } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import type { Logger } from '../../application/ports/system.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import type { AppServices } from '../app-services.js';

const StartRunBody = z
  .object({
    variant: z.string().optional(),
    tags: z.array(z.string()).optional(),
    trials: z.number().int().min(1).max(10).optional(),
  })
  .strict();

const SampleBody = z
  .object({
    suite: z.string().min(1),
    input: z.string().min(1),
    output: z.string(),
    toolCalls: z.array(z.object({ name: z.string(), input: z.unknown() })).optional(),
    traceId: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
    latencyMs: z.number().nonnegative().optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const PromoteBaselineBody = z.object({ force: z.boolean().optional() }).strict();

const PromoteSampleBody = z
  .object({
    expected: z.string().optional(),
    rubric: z.string().optional(),
    mustInclude: z.array(z.string()).optional(),
  })
  .strict();

const ReviewBody = z
  .object({
    verdict: z.enum(['pass', 'fail']),
    reviewer: z.string().trim().min(1).max(100),
    note: z.string().max(2000).optional(),
  })
  .strict();

const ExperimentBody = z
  .object({
    a: z
      .object({ variant: z.string().min(1).optional() })
      .strict()
      .default({}),
    b: z
      .object({ variant: z.string().min(1).optional() })
      .strict()
      .default({}),
    trials: z.number().int().min(1).max(10).optional(),
    tags: z.array(z.string()).optional(),
    pairwise: z.boolean().optional(),
  })
  .strict();

const CompareRunsBody = z
  .object({ runA: z.string().min(1), runB: z.string().min(1), pairwise: z.boolean().optional() })
  .strict();

const RobustnessBody = z
  .object({
    kinds: z
      .array(z.enum(['typos', 'casing', 'noise', 'paraphrase', 'pressure', 'injection']))
      .min(1)
      .optional(),
    tags: z.array(z.string()).optional(),
    variant: z.string().min(1).optional(),
  })
  .strict();

const QueueReason = z.enum(['auto_fail', 'borderline', 'audit']).optional();

const limitQuery = (q: unknown): number => {
  const n = Number(q);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : 50;
};
const optionalString = (q: unknown): string | undefined =>
  typeof q === 'string' && q !== '' ? q : undefined;

export interface HttpOptions {
  readonly publicDir: string;
  readonly traceUiUrl?: string;
  readonly logger: Logger;
  /** Exposición Prometheus de las métricas OTel. En producción, restringir por red o auth. */
  readonly metricsHandler?: (req: IncomingMessage, res: ServerResponse) => void;
}

/** API REST + dashboard estático. La lógica vive en los casos de uso; aquí solo se valida y traduce. */
export function createHttpApp(app: AppServices, options: HttpOptions): express.Express {
  const server = express();
  server.disable('x-powered-by');
  server.use(helmet());
  server.use(express.json({ limit: '1mb' }));

  server.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', mode: app.mode });
  });

  const { metricsHandler } = options;
  if (metricsHandler) {
    server.get('/metrics', (req, res) => {
      metricsHandler(req, res);
    });
  }

  server.get('/api/config', (_req, res) => {
    res.json({ mode: app.mode, traceUiUrl: options.traceUiUrl ?? null });
  });

  server.get('/api/suites', async (_req, res) => {
    res.json(await app.queries.suitesOverview());
  });

  server.post('/api/suites/:suite/runs', async (req: Request<{ suite: string }>, res) => {
    const body = StartRunBody.parse(req.body ?? {});
    const started = await app.runSuite.start(req.params.suite, {
      ...(body.variant !== undefined && { variant: body.variant }),
      ...(body.tags !== undefined && { tags: body.tags }),
      ...(body.trials !== undefined && { trials: body.trials }),
    });
    // La corrida sigue en segundo plano; el cliente consulta GET /api/runs/:id.
    started.completion.catch((error: unknown) => {
      options.logger.error('corrida en segundo plano falló', { runId: started.runId, error: String(error) });
    });
    res.status(202).json({ runId: started.runId });
  });

  // Síncrono: el set de calibración es pequeño (decenas de ejemplos) y el resultado no se persiste.
  server.post('/api/suites/:suite/calibration', async (req: Request<{ suite: string }>, res) => {
    res.json(await app.calibrateJudge.execute(req.params.suite));
  });

  server.get('/api/suites/:suite/trends', async (req: Request<{ suite: string }>, res) => {
    const mode =
      req.query['mode'] === 'live' ? 'live' : req.query['mode'] === 'offline' ? 'offline' : app.mode;
    res.json(await app.queries.trends(req.params.suite, mode, limitQuery(req.query['limit'])));
  });

  server.get('/api/production/health', async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(suite ? [await app.monitor.health(suite)] : await app.monitor.overview());
  });

  server.get('/api/suites/:suite/review/queue', async (req: Request<{ suite: string }>, res) => {
    const reason = QueueReason.parse(optionalString(req.query['reason']));
    res.json(await app.review.queue(req.params.suite, limitQuery(req.query['limit']), reason));
  });

  server.get('/api/suites/:suite/review/stats', async (req: Request<{ suite: string }>, res) => {
    res.json(await app.review.stats(req.params.suite));
  });

  server.post('/api/suites/:suite/review/export', async (req: Request<{ suite: string }>, res) => {
    res.json(await app.review.exportToCalibration(req.params.suite));
  });

  // Sin autenticación (igual que el resto de la API): `reviewer` es declarativo. Ver README.
  server.post('/api/production/samples/:id/review', async (req: Request<{ id: string }>, res) => {
    const body = ReviewBody.parse(req.body);
    res.json(await app.review.review({ sampleId: req.params.id, ...body }));
  });

  server.post('/api/suites/:suite/experiments', async (req: Request<{ suite: string }>, res) => {
    const body = ExperimentBody.parse(req.body ?? {});
    const started = await app.experiments.start({
      suite: req.params.suite,
      a: body.a,
      b: body.b,
      ...(body.trials !== undefined && { trials: body.trials }),
      ...(body.tags !== undefined && { tags: body.tags }),
      ...(body.pairwise !== undefined && { pairwise: body.pairwise }),
    });
    // Las dos corridas siguen en segundo plano; el cliente consulta GET /api/experiments/:id.
    started.completion.catch((error: unknown) => {
      options.logger.error('experimento en segundo plano falló', {
        experimentId: started.experimentId,
        error: String(error),
      });
    });
    res.status(202).json({ experimentId: started.experimentId });
  });

  server.post('/api/experiments/compare', async (req, res) => {
    const body = CompareRunsBody.parse(req.body);
    res
      .status(201)
      .json(await app.experiments.fromRuns(body.runA, body.runB, { pairwise: body.pairwise === true }));
  });

  server.get('/api/experiments', async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(await app.experiments.list({ ...(suite && { suite }), limit: limitQuery(req.query['limit']) }));
  });

  server.get('/api/experiments/:id', async (req: Request<{ id: string }>, res) => {
    res.json(await app.experiments.get(req.params.id));
  });

  server.get('/api/runs', async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(await app.queries.list({ ...(suite && { suite }), limit: limitQuery(req.query['limit']) }));
  });

  server.get('/api/runs/:id', async (req: Request<{ id: string }>, res) => {
    res.json(await app.queries.get(req.params.id));
  });

  server.post('/api/suites/:suite/robustness', async (req: Request<{ suite: string }>, res) => {
    const body = RobustnessBody.parse(req.body ?? {});
    const started = await app.robustness.start({
      suite: req.params.suite,
      ...(body.kinds && { kinds: body.kinds }),
      ...(body.tags && { tags: body.tags }),
      ...(body.variant && { variant: body.variant }),
    });
    started.report.catch((error: unknown) => {
      options.logger.error('prueba de robustez falló', { runId: started.runId, error: String(error) });
    });
    // La corrida sigue en segundo plano; el reporte, en GET /api/runs/:id/robustness.
    res.status(202).json({ runId: started.runId });
  });

  server.get('/api/runs/:id/robustness', async (req: Request<{ id: string }>, res) => {
    res.json(await app.robustness.report(req.params.id));
  });

  server.get('/api/runs/:id/compare', async (req: Request<{ id: string }>, res) => {
    res.json(await app.compare.byRunId(req.params.id));
  });

  server.post('/api/runs/:id/baseline', async (req: Request<{ id: string }>, res) => {
    const body = PromoteBaselineBody.parse(req.body ?? {});
    const run = await app.promoteBaseline.execute(req.params.id, body);
    res.json({ suite: run.suite, mode: run.context.mode, baselineRunId: run.id });
  });

  server.post('/api/production/samples', async (req, res) => {
    const body = SampleBody.parse(req.body);
    res.status(201).json(await app.samples.evaluate(body));
  });

  server.get('/api/production/samples', async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(await app.samples.list({ ...(suite && { suite }), limit: limitQuery(req.query['limit']) }));
  });

  server.post('/api/production/samples/:id/promote', async (req: Request<{ id: string }>, res) => {
    const body = PromoteSampleBody.parse(req.body ?? {});
    res.status(201).json(await app.samples.promote({ sampleId: req.params.id, ...body }));
  });

  server.use(express.static(options.publicDir, { index: 'index.html' }));

  server.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  server.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'invalid_request', issues: error.issues });
    } else if (error instanceof NotFoundError) {
      res.status(404).json({ error: error.code, message: error.message });
    } else if (error instanceof DomainError) {
      res.status(409).json({ error: error.code, message: error.message });
    } else {
      options.logger.error('error no controlado', {
        error: error instanceof Error ? error.stack : String(error),
      });
      res.status(500).json({ error: 'internal_error' });
    }
  });

  return server;
}

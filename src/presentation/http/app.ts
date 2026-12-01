import type { IncomingMessage, ServerResponse } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import type { Logger } from '../../application/ports/system.js';
import { DomainError, NotFoundError } from '../../domain/shared/errors.js';
import { permissionsOf } from '../../domain/security/access.js';
import type { AppServices } from '../app-services.js';
import { observability } from './observability.js';
import { audit, authenticate, guard, principalOf, rateLimit, type AuthOptions } from './security.js';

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
    /** Solo sin autenticación: con claves, quien revisa es la identidad de la clave. */
    reviewer: z.string().trim().min(1).max(100).optional(),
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

const CandidateEdits = z
  .object({
    rubric: z.string().max(4000).optional(),
    expected: z.string().max(4000).optional(),
    mustInclude: z.array(z.string().min(1)).optional(),
    mustNotInclude: z.array(z.string().min(1)).optional(),
    expectedTools: z.array(z.string().min(1)).optional(),
    forbiddenTools: z.array(z.string().min(1)).optional(),
    tags: z.array(z.string().regex(/^[\w:-]+$/)).optional(),
  })
  .strict();

const RejectBody = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();

const CandidateStatus = z.enum(['pending', 'accepted', 'rejected']).optional();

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
  /** Por defecto `off` (tests y desarrollo); el servidor real lo toma de AUTH_MODE (api_key). */
  readonly auth?: AuthOptions;
}

/** API REST + dashboard estático. La lógica vive en los casos de uso; aquí solo se valida y traduce. */
export function createHttpApp(app: AppServices, options: HttpOptions): express.Express {
  const server = express();
  server.disable('x-powered-by');
  server.use(helmet());
  server.use(observability(options.logger, app.metrics));
  server.use(express.json({ limit: '1mb' }));

  const auth: AuthOptions = options.auth ?? { mode: 'off', metricsPublic: true };
  const authn = authenticate(app, auth);
  const can = (permission: Parameters<typeof guard>[1]) => guard(app, permission);
  const read = can('read');

  // Públicos: sondas de salud y la configuración que el dashboard necesita antes de iniciar sesión.
  // Liveness: el proceso responde. No toca dependencias (un reinicio no arregla la base de datos).
  server.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', mode: app.mode });
  });

  // Readiness: ¿puede atender tráfico? 503 si una dependencia falla o si la instancia está drenando.
  server.get('/readyz', async (_req, res) => {
    const report = await app.readiness.report();
    res.status(report.ready ? 200 : 503).json(report);
  });

  server.get('/api/config', (_req, res) => {
    res.json({ mode: app.mode, traceUiUrl: options.traceUiUrl ?? null, authMode: auth.mode });
  });

  const { metricsHandler } = options;
  if (metricsHandler) {
    const metricsGuards = auth.metricsPublic === true ? [] : [authn, can('metrics:read')];
    server.get('/metrics', ...metricsGuards, (req, res) => {
      metricsHandler(req, res);
    });
  }

  // Todo lo demás bajo /api exige identidad; cada ruta exige además su permiso.
  server.use('/api', authn);

  server.get('/api/me', (_req, res) => {
    const principal = principalOf(res);
    res.json({ ...principal, permissions: permissionsOf(principal.roles), authMode: auth.mode });
  });

  server.get('/api/audit', can('audit:read'), async (req, res) => {
    const [entries, verification] = await Promise.all([
      app.audit.list(limitQuery(req.query['limit'])),
      app.audit.verify(),
    ]);
    res.json({ verification, entries });
  });

  server.get('/api/suites', read, async (_req, res) => {
    res.json(await app.queries.suitesOverview());
  });

  server.post('/api/suites/:suite/runs', can('run:start'), async (req: Request<{ suite: string }>, res) => {
    const body = StartRunBody.parse(req.body ?? {});
    const started = await app.runSuite.start(req.params.suite, {
      ...(body.variant !== undefined && { variant: body.variant }),
      ...(body.tags !== undefined && { tags: body.tags }),
      ...(body.trials !== undefined && { trials: body.trials }),
    });
    await audit(app, res, 'run.start', req.params.suite, {
      runId: started.runId,
      ...(body.variant !== undefined && { variant: body.variant }),
      ...(body.trials !== undefined && { trials: body.trials }),
    });
    // La corrida sigue en segundo plano; el cliente consulta GET /api/runs/:id.
    started.completion.catch((error: unknown) => {
      options.logger.error('corrida en segundo plano falló', { runId: started.runId, error: String(error) });
    });
    res.status(202).json({ runId: started.runId });
  });

  // Síncrono: el set de calibración es pequeño (decenas de ejemplos) y el resultado no se persiste.
  server.post(
    '/api/suites/:suite/calibration',
    can('calibration:run'),
    async (req: Request<{ suite: string }>, res) => {
      const report = await app.calibrateJudge.execute(req.params.suite);
      await audit(app, res, 'calibration.run', req.params.suite, { verdict: report.verdict });
      res.json(report);
    },
  );

  server.get('/api/suites/:suite/trends', read, async (req: Request<{ suite: string }>, res) => {
    const mode =
      req.query['mode'] === 'live' ? 'live' : req.query['mode'] === 'offline' ? 'offline' : app.mode;
    res.json(await app.queries.trends(req.params.suite, mode, limitQuery(req.query['limit'])));
  });

  server.get('/api/production/health', read, async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(suite ? [await app.monitor.health(suite)] : await app.monitor.overview());
  });

  server.get('/api/suites/:suite/review/queue', read, async (req: Request<{ suite: string }>, res) => {
    const reason = QueueReason.parse(optionalString(req.query['reason']));
    res.json(await app.review.queue(req.params.suite, limitQuery(req.query['limit']), reason));
  });

  server.get('/api/suites/:suite/review/stats', read, async (req: Request<{ suite: string }>, res) => {
    res.json(await app.review.stats(req.params.suite));
  });

  server.post(
    '/api/suites/:suite/review/export',
    can('dataset:write'),
    async (req: Request<{ suite: string }>, res) => {
      const result = await app.review.exportToCalibration(req.params.suite);
      await audit(app, res, 'calibration.export', req.params.suite, { added: result.added });
      res.json(result);
    },
  );

  // Con claves, quien revisa es la identidad autenticada: el campo `reviewer` del cuerpo se ignora
  // (no se puede etiquetar a nombre de otra persona). Sin autenticación (dev) es obligatorio.
  server.post(
    '/api/production/samples/:id/review',
    can('review:label'),
    async (req: Request<{ id: string }>, res) => {
      const body = ReviewBody.parse(req.body);
      const reviewer = auth.mode === 'api_key' ? principalOf(res).name : body.reviewer;
      if (reviewer === undefined) {
        res.status(400).json({ error: 'invalid_request', message: 'Falta reviewer' });
        return;
      }
      const sample = await app.review.review({
        sampleId: req.params.id,
        verdict: body.verdict,
        reviewer,
        ...(body.note !== undefined && { note: body.note }),
      });
      await audit(app, res, 'review.label', req.params.id, { verdict: body.verdict, suite: sample.suite });
      res.json(sample);
    },
  );

  server.post(
    '/api/suites/:suite/experiments',
    can('run:start'),
    async (req: Request<{ suite: string }>, res) => {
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
      await audit(app, res, 'experiment.start', req.params.suite, {
        experimentId: started.experimentId,
        a: body.a.variant ?? 'suite',
        b: body.b.variant ?? 'suite',
      });
      res.status(202).json({ experimentId: started.experimentId });
    },
  );

  server.post('/api/experiments/compare', can('run:start'), async (req, res) => {
    const body = CompareRunsBody.parse(req.body);
    res
      .status(201)
      .json(await app.experiments.fromRuns(body.runA, body.runB, { pairwise: body.pairwise === true }));
  });

  server.get('/api/experiments', read, async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(await app.experiments.list({ ...(suite && { suite }), limit: limitQuery(req.query['limit']) }));
  });

  server.get('/api/experiments/:id', read, async (req: Request<{ id: string }>, res) => {
    res.json(await app.experiments.get(req.params.id));
  });

  server.get('/api/suites/:suite/coverage', read, async (req: Request<{ suite: string }>, res) => {
    res.json(await app.coverage.report(req.params.suite));
  });

  // Generar solo crea propuestas (no toca el dataset): basta poder ejecutar evals.
  server.post(
    '/api/suites/:suite/candidates/generate',
    can('run:start'),
    async (req: Request<{ suite: string }>, res) => {
      const max = z
        .object({ max: z.number().int().min(1).max(50).optional() })
        .strict()
        .parse(req.body ?? {}).max;
      res.status(201).json(await app.coverage.generate(req.params.suite, max === undefined ? {} : { max }));
    },
  );

  server.get('/api/candidates', read, async (req, res) => {
    const suite = optionalString(req.query['suite']);
    const status = CandidateStatus.parse(optionalString(req.query['status']));
    res.json(
      await app.coverage.list({
        ...(suite && { suite }),
        ...(status && { status }),
        limit: limitQuery(req.query['limit']),
      }),
    );
  });

  // Aceptar escribe en el dataset versionado: mismo permiso que promover una muestra.
  server.post(
    '/api/candidates/:id/accept',
    can('dataset:write'),
    async (req: Request<{ id: string }>, res) => {
      const edits = CandidateEdits.parse(req.body ?? {});
      const result = await app.coverage.accept(req.params.id, principalOf(res).name, edits);
      await audit(app, res, 'candidate.accept', req.params.id, {
        suite: result.candidate.suite,
        caseId: result.evalCase.id,
      });
      res.status(201).json(result);
    },
  );

  server.post(
    '/api/candidates/:id/reject',
    can('dataset:write'),
    async (req: Request<{ id: string }>, res) => {
      const { reason } = RejectBody.parse(req.body);
      const rejected = await app.coverage.reject(req.params.id, principalOf(res).name, reason);
      await audit(app, res, 'candidate.reject', req.params.id, { suite: rejected.suite });
      res.json(rejected);
    },
  );

  server.get('/api/runs', read, async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(await app.queries.list({ ...(suite && { suite }), limit: limitQuery(req.query['limit']) }));
  });

  server.get('/api/runs/:id', read, async (req: Request<{ id: string }>, res) => {
    res.json(await app.queries.get(req.params.id));
  });

  server.post(
    '/api/suites/:suite/robustness',
    can('run:start'),
    async (req: Request<{ suite: string }>, res) => {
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
      await audit(app, res, 'robustness.start', req.params.suite, { runId: started.runId });
      // La corrida sigue en segundo plano; el reporte, en GET /api/runs/:id/robustness.
      res.status(202).json({ runId: started.runId });
    },
  );

  server.get('/api/runs/:id/robustness', read, async (req: Request<{ id: string }>, res) => {
    res.json(await app.robustness.report(req.params.id));
  });

  server.get('/api/runs/:id/compare', read, async (req: Request<{ id: string }>, res) => {
    res.json(await app.compare.byRunId(req.params.id));
  });

  server.post(
    '/api/runs/:id/baseline',
    can('baseline:promote'),
    async (req: Request<{ id: string }>, res) => {
      const body = PromoteBaselineBody.parse(req.body ?? {});
      const run = await app.promoteBaseline.execute(req.params.id, body);
      // `force` queda registrado: "bajar la vara" siempre tiene nombre y fecha.
      await audit(app, res, 'baseline.promote', run.id, {
        suite: run.suite,
        mode: run.context.mode,
        force: body.force === true,
      });
      res.json({ suite: run.suite, mode: run.context.mode, baselineRunId: run.id });
    },
  );

  server.post('/api/production/samples', can('production:ingest'), rateLimit(auth), async (req, res) => {
    const body = SampleBody.parse(req.body);
    res.status(201).json(await app.samples.evaluate(body));
  });

  server.get('/api/production/samples', read, async (req, res) => {
    const suite = optionalString(req.query['suite']);
    res.json(await app.samples.list({ ...(suite && { suite }), limit: limitQuery(req.query['limit']) }));
  });

  server.post(
    '/api/production/samples/:id/promote',
    can('dataset:write'),
    async (req: Request<{ id: string }>, res) => {
      const body = PromoteSampleBody.parse(req.body ?? {});
      const evalCase = await app.samples.promote({ sampleId: req.params.id, ...body });
      await audit(app, res, 'sample.promote', req.params.id, { caseId: evalCase.id });
      res.status(201).json(evalCase);
    },
  );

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

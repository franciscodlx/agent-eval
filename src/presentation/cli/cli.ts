import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { isPerturbation } from '../../domain/robustness/robustness.js';
import { ROLES } from '../../domain/security/access.js';
import type { AuditAction, AuditDetails } from '../../domain/security/audit.js';
import { DomainError } from '../../domain/shared/errors.js';
import type { AppServices } from '../app-services.js';
import { formatCalibration, renderCalibrationMarkdown } from '../reporters/calibration.js';
import { formatCaseLine, formatSummary } from '../reporters/console.js';
import { renderJUnit } from '../reporters/junit.js';
import { renderMarkdown } from '../reporters/markdown.js';
import { formatExperiment, renderExperimentMarkdown } from '../reporters/experiment.js';
import { formatCandidate, formatCoverage } from '../reporters/coverage.js';
import { formatHealth } from '../reporters/monitoring.js';
import { formatRobustness, renderRobustnessMarkdown } from '../reporters/robustness.js';
import { formatQueue, formatReviewStats } from '../reporters/review.js';

export interface CliIO {
  out(line: string): void;
  err(line: string): void;
  /** Quién ejecuta (para la auditoría): `cli:<usuario del sistema>`. */
  readonly actor?: string;
}

/** La CLI es local y de confianza (quien tiene acceso al repo y a los datos), pero queda auditada. */
const auditCli = (
  app: AppServices,
  io: CliIO,
  action: AuditAction,
  target: string,
  details?: AuditDetails,
): Promise<unknown> =>
  app.audit.record({ actor: io.actor ?? 'cli', action, target, outcome: 'ok', ...(details && { details }) });

/** Códigos de salida estables: el CI depende de ellos. */
export const ExitCode = { ok: 0, regression: 1, usage: 2, error: 3 } as const;

const HELP = `agent-evals — evals y observabilidad de agentes

Uso:
  agent-evals run <suite> [opciones]   Ejecuta la suite y aplica los gates de regresión
      --variant <v>        Variante del agente (p. ej. regressed)
      --tags <a,b>         Solo casos con alguna de esas etiquetas
      --trials <n>         Repeticiones por caso (1-10); con ≥ 2 se detectan casos flaky
      --no-gate            No falla el proceso si hay regresión
      --promote            Si pasa, la corrida se convierte en el nuevo baseline
      --report-md <ruta>   Reporte Markdown (usa $GITHUB_STEP_SUMMARY en CI)
      --junit <ruta>       Reporte JUnit XML
      --json <ruta>        Corrida + reporte en JSON
  agent-evals calibrate <suite>        Mide al juez contra etiquetas humanas (exit 1 si no está calibrado)
      --report-md <ruta> · --json <ruta>
  agent-evals monitor [<suite>]        Drift del tráfico de producción (exit 1 si hay alerta; para cron)
  agent-evals review queue <suite> [--limit n] [--reason auto_fail|borderline|audit]
                                       Muestras de producción pendientes de revisión humana
  agent-evals review label <sampleId> pass|fail --reviewer <nombre> [--note <texto>]
  agent-evals review stats <suite>     Acuerdo humano/automático y fugas (exit 1 si supera maxEscapeRate)
  agent-evals review export <suite>    Agrega lo revisado al set de calibración del juez
  agent-evals experiment <suite> --a <variante> --b <variante> [--trials n] [--tags a,b] [--pairwise]
      [--report-md <ruta>] [--json <ruta>]   A/B pareado (exit 1 si B es significativamente peor)
  agent-evals experiment --runs <runIdA> <runIdB> [--pairwise]   Compara dos corridas existentes
  agent-evals robustness <suite> [--kinds typos,casing,noise,paraphrase,pressure,injection]
      [--tags a,b] [--variant v] [--report-md <ruta>] [--json <ruta>]
                                       Pruebas metamórficas (exit 1 si la robustez < minRobustness)
  agent-evals keys create --name <nombre> --roles <rol,rol>   Crea una clave de API (se muestra una vez)
      roles: viewer · operator · reviewer · ingest · admin
  agent-evals keys list · agent-evals keys revoke <id>
  agent-evals audit list [--limit n] · agent-evals audit verify   (verify: exit 1 si la cadena está rota)
  agent-evals coverage <suite> [--json <ruta>]   Cobertura del dataset vs producción (exit 1 bajo el mínimo)
  agent-evals candidates generate <suite> [--max n]   Propone casos desde huecos y fallos de producción
  agent-evals candidates list [--suite s] [--status pending|accepted|rejected]
  agent-evals candidates accept <id> [--rubric t] [--must-include a,b] [--must-not-include a,b]
      [--expected-tools a,b] [--tags a,b]          Agrega el caso al dataset (con tus ediciones)
  agent-evals candidates reject <id> --reason <texto>
  agent-evals storage status          Backend (file/postgres), versión de esquema, conteos y cadena de auditoría
  agent-evals storage import          Copia los datos de .data/ (archivos) a PostgreSQL (idempotente)
  agent-evals compare <runId>          Compara una corrida con el baseline
  agent-evals baseline <runId> [--force]  Promueve una corrida a baseline (--force si no pasa los gates)
  agent-evals list [--suite <s>]       Corridas recientes
  agent-evals suites                   Suites disponibles

Salida: 0 ok · 1 regresión · 2 uso incorrecto · 3 error`;

async function writeOut(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

export async function runCli(argv: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'run':
        return await runCommand(rest, app, io);
      case 'calibrate':
        return await calibrateCommand(rest, app, io);
      case 'monitor': {
        const health = rest[0] ? [await app.monitor.health(rest[0])] : await app.monitor.overview();
        for (const h of health) io.out(formatHealth(h));
        return health.some((h) => h.status === 'alert') ? ExitCode.regression : ExitCode.ok;
      }
      case 'review':
        return await reviewCommand(rest, app, io);
      case 'experiment':
        return await experimentCommand(rest, app, io);
      case 'keys':
        return await keysCommand(rest, app, io);
      case 'audit':
        return await auditCommand(rest, app, io);
      case 'storage':
        return await storageCommand(rest, app, io);
      case 'coverage':
        return await coverageCommand(rest, app, io);
      case 'candidates':
        return await candidatesCommand(rest, app, io);
      case 'robustness':
        return await robustnessCommand(rest, app, io);
      case 'compare': {
        const runId = rest[0];
        if (!runId) return usage(io, 'Falta <runId>');
        const report = await app.compare.byRunId(runId);
        const run = await app.queries.get(runId);
        io.out(formatSummary(run, report, app.traceUrl));
        return report.verdict === 'pass' ? ExitCode.ok : ExitCode.regression;
      }
      case 'baseline': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { force: { type: 'boolean', default: false } },
        });
        const runId = positionals[0];
        if (!runId) return usage(io, 'Falta <runId>');
        const run = await app.promoteBaseline.execute(runId, { force: values.force });
        await auditCli(app, io, 'baseline.promote', run.id, {
          suite: run.suite,
          mode: run.context.mode,
          force: values.force,
        });
        io.out(`Baseline de '${run.suite}' (${run.context.mode}) → ${run.id}`);
        return ExitCode.ok;
      }
      case 'list': {
        const { values } = parseArgs({ args: rest, options: { suite: { type: 'string' } } });
        const runs = await app.queries.list({ ...(values.suite && { suite: values.suite }), limit: 20 });
        for (const r of runs) {
          const rate = r.summary ? `${(r.summary.passRate * 100).toFixed(1)}%` : '—';
          io.out(`${r.id}  ${r.suite.padEnd(16)} ${r.status.padEnd(9)} ${r.context.mode.padEnd(7)} ${rate}`);
        }
        return ExitCode.ok;
      }
      case 'suites': {
        for (const o of await app.queries.suitesOverview()) {
          io.out(
            `${o.suite.name.padEnd(20)} ${String(o.caseCount).padStart(3)} casos  ${o.suite.description ?? ''}`,
          );
        }
        return ExitCode.ok;
      }
      case undefined:
      case 'help':
      case '--help':
        io.out(HELP);
        return ExitCode.ok;
      default:
        return usage(io, `Comando desconocido: ${command}`);
    }
  } catch (error) {
    if (error instanceof DomainError) {
      io.err(`✖ ${error.message}`);
      return ExitCode.usage;
    }
    io.err(`✖ ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return ExitCode.error;
  }
}

function usage(io: CliIO, message: string): number {
  io.err(`✖ ${message}\n\n${HELP}`);
  return ExitCode.usage;
}

async function runCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      variant: { type: 'string' },
      tags: { type: 'string' },
      trials: { type: 'string' },
      'no-gate': { type: 'boolean', default: false },
      promote: { type: 'boolean', default: false },
      'report-md': { type: 'string' },
      junit: { type: 'string' },
      json: { type: 'string' },
    },
  });
  const suite = positionals[0];
  if (!suite) return usage(io, 'Falta <suite>');
  const trials = values.trials === undefined ? undefined : Number(values.trials);
  if (trials !== undefined && !Number.isInteger(trials)) return usage(io, '--trials debe ser un entero');

  io.out(
    `▶ Ejecutando suite '${suite}' en modo ${app.mode}${values.variant ? ` (variante ${values.variant})` : ''}`,
  );
  const run = await app.runSuite.execute(suite, {
    ...(values.variant && { variant: values.variant }),
    ...(values.tags && { tags: values.tags.split(',').map((t) => t.trim()) }),
    ...(trials !== undefined && { trials }),
    onCaseFinished: (r, done, total) => {
      io.out(formatCaseLine(r, done, total));
    },
  });
  if (run.status !== 'completed') {
    io.err(`✖ La corrida falló: ${run.error ?? 'error desconocido'}`);
    return ExitCode.error;
  }

  const report = await app.compare.forRun(run);
  io.out(formatSummary(run, report, app.traceUrl));

  if (values['report-md']) await writeOut(values['report-md'], renderMarkdown(run, report, app.traceUrl));
  if (values.junit) await writeOut(values.junit, renderJUnit(run));
  if (values.json) await writeOut(values.json, `${JSON.stringify({ run, report }, null, 2)}\n`);

  if (values.promote && report.verdict === 'pass') {
    await app.promoteBaseline.execute(run.id);
    await auditCli(app, io, 'baseline.promote', run.id, {
      suite: run.suite,
      mode: run.context.mode,
      force: false,
    });
    io.out(`★ Nuevo baseline: ${run.id}`);
  }
  return report.verdict === 'fail' && !values['no-gate'] ? ExitCode.regression : ExitCode.ok;
}

async function calibrateCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { 'report-md': { type: 'string' }, json: { type: 'string' } },
  });
  const suite = positionals[0];
  if (!suite) return usage(io, 'Falta <suite>');
  io.out(`▶ Calibrando el juez de '${suite}' en modo ${app.mode}`);
  const report = await app.calibrateJudge.execute(suite);
  io.out(formatCalibration(report));
  if (values['report-md']) await writeOut(values['report-md'], renderCalibrationMarkdown(report));
  if (values.json) await writeOut(values.json, `${JSON.stringify(report, null, 2)}\n`);
  return report.verdict === 'pass' ? ExitCode.ok : ExitCode.regression;
}

async function reviewCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      limit: { type: 'string', default: '20' },
      reason: { type: 'string' },
      reviewer: { type: 'string' },
      note: { type: 'string' },
    },
  });
  const [action, target, verdict] = positionals;
  if (!target) return usage(io, 'Uso: review queue|stats|export <suite> · review label <sampleId> pass|fail');
  switch (action ?? '') {
    case 'queue': {
      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1) return usage(io, '--limit debe ser un entero positivo');
      const reason = values.reason;
      if (reason !== undefined && reason !== 'auto_fail' && reason !== 'borderline' && reason !== 'audit') {
        return usage(io, '--reason debe ser auto_fail, borderline o audit');
      }
      io.out(formatQueue(await app.review.queue(target, limit, reason)));
      return ExitCode.ok;
    }
    case 'stats': {
      const stats = await app.review.stats(target);
      io.out(formatReviewStats(stats));
      return stats.verdict === 'pass' ? ExitCode.ok : ExitCode.regression;
    }
    case 'label': {
      if (verdict !== 'pass' && verdict !== 'fail') return usage(io, 'El veredicto debe ser pass o fail');
      if (!values.reviewer) return usage(io, 'Falta --reviewer <nombre>');
      const sample = await app.review.review({
        sampleId: target,
        verdict,
        reviewer: values.reviewer,
        ...(values.note !== undefined && { note: values.note }),
      });
      await auditCli(app, io, 'review.label', sample.id, { verdict, suite: sample.suite });
      const agrees = (verdict === 'pass') === sample.passed;
      io.out(
        `✔ ${sample.id} etiquetada ${verdict} (${sample.review?.reason ?? ''})` +
          (agrees ? '' : ' · discrepa del veredicto automático'),
      );
      return ExitCode.ok;
    }
    case 'export': {
      const result = await app.review.exportToCalibration(target);
      await auditCli(app, io, 'calibration.export', result.suite, { added: result.added });
      io.out(
        `✔ ${result.added} ejemplo(s) agregados al set de calibración de '${result.suite}'` +
          ` (${result.alreadyExported} ya estaban). Ejecuta 'agent-evals calibrate ${result.suite}'.`,
      );
      return ExitCode.ok;
    }
    default:
      return usage(io, `Acción de review desconocida: ${action ?? ''}`);
  }
}

async function experimentCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      a: { type: 'string' },
      b: { type: 'string' },
      runs: { type: 'boolean', default: false },
      trials: { type: 'string' },
      tags: { type: 'string' },
      pairwise: { type: 'boolean', default: false },
      'report-md': { type: 'string' },
      json: { type: 'string' },
    },
  });

  let experiment;
  if (values.runs) {
    const [runA, runB] = positionals;
    if (!runA || !runB) return usage(io, 'Uso: experiment --runs <runIdA> <runIdB>');
    experiment = await app.experiments.fromRuns(runA, runB, { pairwise: values.pairwise });
  } else {
    const suite = positionals[0];
    if (!suite) return usage(io, 'Falta <suite>');
    if (values.a === undefined && values.b === undefined) {
      return usage(io, 'Indica al menos --a o --b (sin ambas sería una prueba A/A)');
    }
    const trials = values.trials === undefined ? undefined : Number(values.trials);
    if (trials !== undefined && !Number.isInteger(trials)) return usage(io, '--trials debe ser un entero');
    io.out(`▶ Experimento en '${suite}' (${app.mode}): A=${values.a ?? 'suite'} vs B=${values.b ?? 'suite'}`);
    experiment = await app.experiments.execute({
      suite,
      a: values.a === undefined ? {} : { variant: values.a },
      b: values.b === undefined ? {} : { variant: values.b },
      ...(trials !== undefined && { trials }),
      ...(values.tags && { tags: values.tags.split(',').map((t) => t.trim()) }),
      pairwise: values.pairwise,
    });
  }

  io.out(formatExperiment(experiment));
  if (values['report-md']) await writeOut(values['report-md'], renderExperimentMarkdown(experiment));
  if (values.json) await writeOut(values.json, `${JSON.stringify(experiment, null, 2)}\n`);
  if (experiment.status === 'failed') return ExitCode.error;
  return experiment.analysis?.verdict === 'b_worse' ? ExitCode.regression : ExitCode.ok;
}

async function robustnessCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      kinds: { type: 'string' },
      tags: { type: 'string' },
      variant: { type: 'string' },
      'report-md': { type: 'string' },
      json: { type: 'string' },
    },
  });
  const suite = positionals[0];
  if (!suite) return usage(io, 'Falta <suite>');
  const kinds = values.kinds?.split(',').map((k) => k.trim());
  const invalid = kinds?.filter((k) => !isPerturbation(k)) ?? [];
  if (invalid.length > 0) return usage(io, `Perturbación desconocida: ${invalid.join(', ')}`);
  io.out(`▶ Robustez de '${suite}' (${app.mode})${kinds ? `: ${kinds.join(', ')}` : ''}`);
  const report = await app.robustness.execute({
    suite,
    ...(kinds && { kinds: kinds.filter(isPerturbation) }),
    ...(values.tags && { tags: values.tags.split(',').map((t) => t.trim()) }),
    ...(values.variant && { variant: values.variant }),
  });
  io.out(formatRobustness(report));
  if (values['report-md']) await writeOut(values['report-md'], renderRobustnessMarkdown(report));
  if (values.json) await writeOut(values.json, `${JSON.stringify(report, null, 2)}\n`);
  return report.verdict === 'pass' ? ExitCode.ok : ExitCode.regression;
}

async function keysCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { name: { type: 'string' }, roles: { type: 'string' } },
  });
  const [action, id] = positionals;
  switch (action ?? '') {
    case 'create': {
      if (!values.name || !values.roles)
        return usage(io, 'Uso: keys create --name <nombre> --roles <rol,rol>');
      const created = await app.access.createKey({
        name: values.name,
        roles: values.roles.split(',').map((r) => r.trim()),
      });
      await auditCli(app, io, 'key.create', created.record.id, {
        name: created.record.name,
        roles: created.record.roles.join(','),
      });
      io.out(
        `✔ Clave '${created.record.name}' (${created.record.roles.join(', ')}) · id ${created.record.id}`,
      );
      io.out('  Guárdala ahora: no se vuelve a mostrar (solo se almacena su hash).');
      io.out(created.key);
      return ExitCode.ok;
    }
    case 'list': {
      const keys = await app.access.listKeys();
      if (keys.length === 0) io.out('No hay claves. Crea una con: keys create --name <n> --roles admin');
      for (const k of keys) {
        io.out(
          `${k.id}  ${k.name.padEnd(20)} ${k.roles.join(',').padEnd(24)} ${k.createdAt}` +
            (k.revokedAt ? `  REVOCADA ${k.revokedAt}` : ''),
        );
      }
      return ExitCode.ok;
    }
    case 'revoke': {
      if (!id) return usage(io, 'Uso: keys revoke <id>');
      const revoked = await app.access.revoke(id);
      await auditCli(app, io, 'key.revoke', revoked.id, { name: revoked.name });
      io.out(`✔ Clave ${revoked.id} (${revoked.name}) revocada`);
      return ExitCode.ok;
    }
    default:
      return usage(io, `Acción de keys desconocida. Roles válidos: ${ROLES.join(', ')}`);
  }
}

async function auditCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { limit: { type: 'string', default: '30' } },
  });
  switch (positionals[0] ?? '') {
    case 'list': {
      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1) return usage(io, '--limit debe ser un entero positivo');
      for (const e of await app.audit.list(limit)) {
        const details = e.details ? ` ${JSON.stringify(e.details)}` : '';
        io.out(
          `#${e.seq} ${e.at} ${e.outcome.padEnd(6)} ${e.action.padEnd(18)} ${e.actor} → ${e.target ?? '—'}${details}`,
        );
      }
      return ExitCode.ok;
    }
    case 'verify': {
      const v = await app.audit.verify();
      io.out(
        v.valid
          ? `✔ Cadena de auditoría íntegra (${v.checked} entradas)`
          : `✖ Cadena rota en la entrada #${v.brokenAt ?? '?'}: ${v.reason ?? ''}`,
      );
      return v.valid ? ExitCode.ok : ExitCode.regression;
    }
    default:
      return usage(io, 'Uso: audit list [--limit n] · audit verify');
  }
}

async function storageCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  switch (args[0] ?? '') {
    case 'status': {
      const s = await app.storage.status();
      io.out(
        `Almacenamiento: ${s.backend}${s.schemaVersion === null ? '' : ` · esquema v${s.schemaVersion}`}`,
      );
      io.out(
        `  corridas ${s.counts.runs} · muestras ${s.counts.samples} · experimentos ${s.counts.experiments} · ` +
          `claves ${s.counts.keys} · auditoría ${s.counts.audit}`,
      );
      io.out(`  cadena de auditoría: ${s.audit.valid ? 'íntegra' : `ROTA en #${s.audit.brokenAt ?? '?'}`}`);
      if (s.importable) io.out('  ⚠ hay datos en archivos sin importar: agent-evals storage import');
      return s.audit.valid ? ExitCode.ok : ExitCode.regression;
    }
    case 'import': {
      const r = await app.storage.importFromFiles();
      await auditCli(app, io, 'storage.import', 'postgres', {
        runs: r.runs,
        samples: r.samples,
        experiments: r.experiments,
        keys: r.keys,
        audit: r.audit,
      });
      io.out(
        `✔ Importado: ${r.runs} corridas · ${r.samples} muestras · ${r.experiments} experimentos · ${r.keys} claves · ` +
          (r.auditSkipped
            ? 'auditoría ya importada'
            : `${r.audit} entradas de auditoría (cadena conservada)`),
      );
      return ExitCode.ok;
    }
    default:
      return usage(io, 'Uso: storage status · storage import');
  }
}

async function coverageCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { json: { type: 'string' } },
  });
  const suite = positionals[0];
  if (!suite) return usage(io, 'Falta <suite>');
  const report = await app.coverage.report(suite);
  io.out(formatCoverage(report));
  if (values.json) await writeOut(values.json, `${JSON.stringify(report, null, 2)}\n`);
  return report.verdict === 'pass' ? ExitCode.ok : ExitCode.regression;
}

const list = (v: string | undefined): string[] | undefined =>
  v === undefined
    ? undefined
    : v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);

async function candidatesCommand(args: readonly string[], app: AppServices, io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      max: { type: 'string', default: '5' },
      suite: { type: 'string' },
      status: { type: 'string' },
      rubric: { type: 'string' },
      'must-include': { type: 'string' },
      'must-not-include': { type: 'string' },
      'expected-tools': { type: 'string' },
      tags: { type: 'string' },
      reason: { type: 'string' },
    },
  });
  const [action, target] = positionals;
  const actor = io.actor ?? 'cli';
  switch (action ?? '') {
    case 'generate': {
      if (!target) return usage(io, 'Uso: candidates generate <suite> [--max n]');
      const max = Number(values.max);
      const result = await app.coverage.generate(target, { max });
      for (const c of result.created) io.out(formatCandidate(c));
      io.out(`✔ ${result.created.length} candidato(s) nuevos · ${result.skipped} descartados por duplicados`);
      return ExitCode.ok;
    }
    case 'list': {
      const status = values.status;
      if (status !== undefined && status !== 'pending' && status !== 'accepted' && status !== 'rejected') {
        return usage(io, '--status debe ser pending, accepted o rejected');
      }
      const items = await app.coverage.list({
        ...(values.suite && { suite: values.suite }),
        ...(status && { status }),
        limit: 50,
      });
      if (items.length === 0) io.out('No hay candidatos.');
      for (const c of items) io.out(formatCandidate(c));
      return ExitCode.ok;
    }
    case 'accept': {
      if (!target) return usage(io, 'Uso: candidates accept <id> [--rubric …]');
      const edits = {
        ...(values.rubric !== undefined && { rubric: values.rubric }),
        ...(values['must-include'] !== undefined && { mustInclude: list(values['must-include']) }),
        ...(values['must-not-include'] !== undefined && { mustNotInclude: list(values['must-not-include']) }),
        ...(values['expected-tools'] !== undefined && { expectedTools: list(values['expected-tools']) }),
        ...(values.tags !== undefined && { tags: list(values.tags) ?? [] }),
      };
      const { candidate, evalCase } = await app.coverage.accept(target, actor, edits);
      await auditCli(app, io, 'candidate.accept', candidate.id, {
        suite: candidate.suite,
        caseId: evalCase.id,
      });
      io.out(
        `✔ Caso ${evalCase.id} agregado al dataset de '${candidate.suite}'. Regenera el baseline: run --promote`,
      );
      return ExitCode.ok;
    }
    case 'reject': {
      if (!target || !values.reason) return usage(io, 'Uso: candidates reject <id> --reason <texto>');
      const rejected = await app.coverage.reject(target, actor, values.reason);
      await auditCli(app, io, 'candidate.reject', rejected.id, { suite: rejected.suite });
      io.out(`✔ Candidato ${rejected.id} rechazado`);
      return ExitCode.ok;
    }
    default:
      return usage(io, 'Uso: candidates generate|list|accept|reject');
  }
}

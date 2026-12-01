import { styleText } from 'node:util';
import type { RegressionReport } from '../../domain/regression/compare.js';
import { attemptsOf, isFlaky, type CaseResult, type EvalRun } from '../../domain/run/eval-run.js';

const green = (s: string): string => styleText('green', s);
const red = (s: string): string => styleText('red', s);
const dim = (s: string): string => styleText('dim', s);
const bold = (s: string): string => styleText('bold', s);
const yellow = (s: string): string => styleText('yellow', s);

export function formatCaseLine(r: CaseResult, done: number, total: number): string {
  const status = r.passed ? green('PASS') : isFlaky(r) ? yellow('FLKY') : r.error ? red('ERR ') : red('FAIL');
  const all = attemptsOf(r);
  const trials = all.length > 1 ? ` ${all.filter((a) => a.passed).length}/${all.length}` : '';
  const scores = r.scores
    .filter((s) => s.skipped !== true)
    .map((s) => `${s.scorer}=${s.value.toFixed(2)}`)
    .join(' ');
  return `  [${String(done).padStart(2)}/${total}] ${status}${trials} ${r.caseId.padEnd(30)} ${dim(`${r.latencyMs}ms ${scores}`)}`;
}

export function formatSummary(
  run: EvalRun,
  report: RegressionReport,
  traceUrl?: (id: string) => string,
): string {
  const s = run.summary;
  const out: string[] = [''];
  if (s) {
    out.push(
      bold(`Suite ${run.suite} · ${run.id} · modo ${run.context.mode}`),
      `  pass rate ${bold(`${(s.passRate * 100).toFixed(1)}%`)} (${s.passed}/${s.total}) · p95 ${s.latencyP95Ms} ms · costo $${s.totalCostUsd.toFixed(4)}` +
        (s.avgToolCalls === undefined
          ? ''
          : ` · ${s.avgToolCalls.toFixed(2)} pasos/ejecución` +
            ((s.redundantToolCalls ?? 0) > 0 ? yellow(` (${s.redundantToolCalls ?? 0} repetidos)`) : '')),
      ...(s.trials > 1
        ? [
            `  ${s.trials} repeticiones por caso · pass@1 ${(s.attemptPassRate * 100).toFixed(1)}% · ` +
              (s.flaky > 0 ? yellow(`${s.flaky} caso(s) flaky`) : '0 casos flaky'),
          ]
        : []),
      ...s.scorers.map((x) =>
        dim(
          `  · ${x.scorer.padEnd(16)} media ${x.mean.toFixed(3)}  aprobados ${(x.passRate * 100).toFixed(0)}%`,
        ),
      ),
      '',
    );
  }
  out.push(bold(`Gates vs baseline ${report.baselineRunId ?? '(ninguno)'}`));
  for (const g of report.gates) {
    const mark = g.status === 'pass' ? green('✔') : g.status === 'fail' ? red('✖') : yellow('–');
    out.push(`  ${mark} ${g.gate.padEnd(28)} ${g.message}`);
  }
  for (const w of report.warnings) out.push(yellow(`  ⚠ ${w}`));
  if (traceUrl) {
    for (const r of run.results.filter((x) => !x.passed))
      out.push(dim(`  ↳ ${r.caseId}: ${traceUrl(r.traceId)}`));
  }
  out.push(
    '',
    report.verdict === 'pass' ? green(bold('VEREDICTO: PASS')) : red(bold('VEREDICTO: FAIL (regresión)')),
    '',
  );
  return out.join('\n');
}

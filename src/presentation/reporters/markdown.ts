import type { RegressionReport } from '../../domain/regression/compare.js';
import { attemptsOf, isFlaky, type EvalRun } from '../../domain/run/eval-run.js';

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;
const icon = { pass: '✅', fail: '❌', skipped: '⏭️' } as const;
const cell = (s: string): string => s.replaceAll('|', '\\|').replaceAll('\n', ' ');

/** Reporte para `$GITHUB_STEP_SUMMARY` o comentario de PR. */
export function renderMarkdown(
  run: EvalRun,
  report: RegressionReport,
  traceUrl?: (traceId: string) => string,
): string {
  const s = run.summary;
  const ok = report.verdict === 'pass';
  const ctx = run.context;
  const lines: string[] = [
    `## ${ok ? '✅' : '❌'} Evals \`${run.suite}\` — ${ok ? 'sin regresiones' : 'regresión detectada'}`,
    '',
    [
      `Corrida \`${run.id}\``,
      `modo **${ctx.mode}**`,
      `agente \`${ctx.agent}\`${ctx.agentModel ? ` (${ctx.agentModel})` : ''}`,
      ctx.judgeModel ? `juez \`${ctx.judgeModel}\`` : '',
      ctx.gitSha ? `commit \`${ctx.gitSha.slice(0, 8)}\`` : '',
      `baseline ${report.baselineRunId ? `\`${report.baselineRunId}\`` : '_ninguno_'}`,
    ]
      .filter(Boolean)
      .join(' · '),
    '',
  ];

  if (s) {
    lines.push(
      '| Pass rate | Casos | Repeticiones | Flaky | p50 | p95 | Costo | Tokens | Pasos/ejecución |',
      '|---|---|---|---|---|---|---|---|---|',
      `| **${pct(s.passRate)}** | ${s.passed}/${s.total} | ${s.trials} | ${s.flaky} | ${s.latencyP50Ms} ms | ${s.latencyP95Ms} ms | $${s.totalCostUsd.toFixed(4)} | ${s.totalTokens} | ${s.avgToolCalls?.toFixed(2) ?? '—'} |`,
      '',
      '### Gates',
      '| | Gate | Resultado |',
      '|---|---|---|',
      ...report.gates.map((g) => `| ${icon[g.status]} | \`${g.gate}\` | ${g.message} |`),
      '',
      '### Scorers',
      '| Scorer | Media | Aprobados | Evaluados |',
      '|---|---|---|---|',
      ...s.scorers.map(
        (x) => `| \`${x.scorer}\` | ${x.mean.toFixed(3)} | ${pct(x.passRate)} | ${x.evaluated} |`,
      ),
    );
  }

  const newFailures = new Set(
    report.caseDiffs.filter((d) => d.change === 'new_failure').map((d) => d.caseId),
  );
  const failed = run.results.filter((r) => !r.passed);
  if (failed.length > 0) {
    lines.push('', '### Casos fallidos', '| Caso | Motivo | Traza |', '|---|---|---|');
    for (const r of failed) {
      const reasons =
        r.error ??
        r.scores
          .filter((x) => !x.passed && x.skipped !== true)
          .map((x) => `${x.scorer}: ${x.reason}`)
          .join('<br>');
      const all = attemptsOf(r);
      const mark =
        (newFailures.has(r.caseId) ? ' 🆕' : '') +
        (isFlaky(r) ? ` 🎲 ${all.filter((a) => a.passed).length}/${all.length}` : '');
      const short = r.traceId.slice(0, 8);
      const trace = traceUrl ? `[${short}](${traceUrl(r.traceId)})` : `\`${short}\``;
      lines.push(`| \`${r.caseId}\`${mark} | ${cell(reasons)} | ${trace} |`);
    }
  }
  if (report.warnings.length > 0) lines.push('', ...report.warnings.map((w) => `> ⚠️ ${w}`));
  return `${lines.join('\n')}\n`;
}

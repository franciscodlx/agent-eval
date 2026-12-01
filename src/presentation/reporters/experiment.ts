import { styleText } from 'node:util';
import type {
  Experiment,
  ExperimentVerdict,
  PairedDelta,
  PairwiseSummary,
} from '../../domain/experiment/experiment.js';

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;
const signed = (n: number, digits = 3): string => `${n >= 0 ? '+' : ''}${n.toFixed(digits)}`;

export const VERDICT_LABEL: Record<ExperimentVerdict, string> = {
  b_better: 'B ES MEJOR',
  b_worse: 'B ES PEOR',
  no_significant_difference: 'SIN DIFERENCIA SIGNIFICATIVA',
  insufficient_data: 'DATOS INSUFICIENTES',
};

const verdictStyle = (v: ExperimentVerdict): string =>
  v === 'b_better'
    ? styleText('green', styleText('bold', VERDICT_LABEL[v]))
    : v === 'b_worse'
      ? styleText('red', styleText('bold', VERDICT_LABEL[v]))
      : styleText('yellow', VERDICT_LABEL[v]);

const deltaLine = (name: string, d: PairedDelta | null, digits = 3): string | null => {
  if (!d) return null;
  const mark = d.significant === 'higher' ? ' ▲' : d.significant === 'lower' ? ' ▼' : '';
  return (
    `  · ${name.padEnd(16)} A ${d.meanA.toFixed(digits)}  B ${d.meanB.toFixed(digits)}  ` +
    `Δ ${signed(d.diff, digits)} [${signed(d.low, digits)}, ${signed(d.high, digits)}]${mark}`
  );
};

function pairwiseLines(p: PairwiseSummary): string[] {
  return [
    styleText('bold', `  Juez por pares (${p.judgeModel}, ambos órdenes)`),
    `  · B gana ${p.bWins} · A gana ${p.aWins} · empates ${p.ties} · inconsistentes ${p.inconsistent}`,
    p.bWinRate === null
      ? '  · sin preferencias firmes'
      : `  · tasa de victoria de B ${pct(p.bWinRate)}` +
        (p.interval ? ` (IC95% ${pct(p.interval.low)}–${pct(p.interval.high)})` : ''),
  ];
}

/** Salida de `agent-evals experiment`. */
export function formatExperiment(e: Experiment): string {
  const out = ['', styleText('bold', `Experimento ${e.id} · suite ${e.suite} · ${e.mode}`)];
  out.push(`  ${e.a.label} (${e.a.runId ?? '—'})  vs  ${e.b.label} (${e.b.runId ?? '—'})`);
  const an = e.analysis;
  if (!an) {
    out.push(`  estado: ${e.status}${e.error ? ` · ${e.error}` : ''}`, '');
    return out.join('\n');
  }
  out.push(
    `  ${an.pairs} casos pareados · pass rate A ${pct(an.passRate.a)} → B ${pct(an.passRate.b)} ` +
      `· discordantes ${an.passRate.onlyAPassed} (solo A) / ${an.passRate.onlyBPassed} (solo B) ` +
      `· McNemar p = ${an.passRate.pValue.toFixed(4)}`,
    styleText('dim', '  Diferencias B − A con IC95% bootstrap (▲/▼ = el intervalo excluye 0):'),
    ...[
      ...an.scorers.map((s) => deltaLine(s.scorer, s)),
      deltaLine('pasos', an.toolCalls, 2),
      deltaLine('latencia (ms)', an.latencyMs, 0),
      deltaLine('costo (USD)', an.costUsd, 5),
    ].filter((l): l is string => l !== null),
  );
  if (an.discordant.length > 0) {
    out.push(
      styleText('dim', '  Casos discordantes:'),
      ...an.discordant.map(
        (d) =>
          `    ${d.passedIn === 'a' ? styleText('red', '▼') : styleText('green', '▲')} ${d.caseId} (solo pasa en ${d.passedIn.toUpperCase()})`,
      ),
    );
  }
  if (e.pairwise) out.push(...pairwiseLines(e.pairwise));
  out.push('', `VEREDICTO: ${verdictStyle(an.verdict)}`, ...an.findings.map((f) => `  · ${f}`));
  for (const w of an.warnings) out.push(styleText('yellow', `  ⚠ ${w}`));
  out.push('');
  return out.join('\n');
}

/** Reporte Markdown para el resumen del job o un comentario de PR. */
export function renderExperimentMarkdown(e: Experiment): string {
  const an = e.analysis;
  const lines = [
    `## Experimento A/B · \`${e.suite}\``,
    '',
    `**${e.a.label}** vs **${e.b.label}** · modo ${e.mode}`,
    '',
  ];
  if (!an) return [...lines, `Estado: ${e.status} ${e.error ?? ''}`, ''].join('\n');
  const row = (name: string, d: PairedDelta | null, digits = 3) =>
    d
      ? `| ${name} | ${d.meanA.toFixed(digits)} | ${d.meanB.toFixed(digits)} | ${signed(d.diff, digits)} | [${signed(d.low, digits)}, ${signed(d.high, digits)}] | ${d.significant === 'higher' ? '▲' : d.significant === 'lower' ? '▼' : '—'} |`
      : null;
  lines.push(
    `### Veredicto: ${VERDICT_LABEL[an.verdict]}`,
    '',
    ...an.findings.map((f) => `- ${f}`),
    ...an.warnings.map((w) => `- ⚠ ${w}`),
    '',
    `| Métrica | A | B | Δ (B − A) | IC95% | Significativo |`,
    '|---|---|---|---|---|---|',
    `| Pass rate | ${pct(an.passRate.a)} | ${pct(an.passRate.b)} | ${signed(an.passRate.diff * 100, 1)} pp | McNemar p = ${an.passRate.pValue.toFixed(4)} | ${an.verdict === 'b_better' ? '▲' : an.verdict === 'b_worse' ? '▼' : '—'} |`,
    ...[
      ...an.scorers.map((s) => row(`\`${s.scorer}\``, s)),
      row('Pasos', an.toolCalls, 2),
      row('Latencia (ms)', an.latencyMs, 0),
      row('Costo (USD)', an.costUsd, 5),
    ].filter((l): l is string => l !== null),
    '',
  );
  if (an.discordant.length > 0) {
    lines.push(
      '**Casos discordantes:** ' +
        an.discordant.map((d) => `\`${d.caseId}\` (${d.passedIn.toUpperCase()})`).join(', '),
      '',
    );
  }
  if (e.pairwise) {
    const p = e.pairwise;
    lines.push(
      `**Juez por pares** (\`${p.judgeModel}\`, ambos órdenes): B gana ${p.bWins} · A gana ${p.aWins} · empates ${p.ties} · inconsistentes ${p.inconsistent}` +
        (p.bWinRate === null ? '' : ` · tasa de victoria de B ${pct(p.bWinRate)}`),
      '',
    );
  }
  return lines.join('\n');
}

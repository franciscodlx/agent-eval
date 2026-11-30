import { styleText } from 'node:util';
import type { CalibrationReport } from '../../application/use-cases/calibrate-judge.js';

const pct = (n: number | null): string => (n === null ? '—' : `${(n * 100).toFixed(1)}%`);
const num = (n: number | null): string => (n === null ? '—' : n.toFixed(2));
const cell = (s: string): string => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
const label = (pass: boolean): string => (pass ? 'aprueba' : 'reprueba');
const gateIcon = { pass: '✅', fail: '❌', skipped: '⏭️' } as const;

/** Salida de consola de `agent-evals calibrate`. */
export function formatCalibration(report: CalibrationReport): string {
  const out: string[] = [
    '',
    styleText('bold', `Calibración del juez · suite ${report.suite} · ${report.judgeModel} (${report.mode})`),
    `  ${report.examples} ejemplos etiquetados por humanos`,
  ];
  for (const s of report.scorers) {
    const m = s.metrics;
    out.push(
      '',
      styleText('bold', `  Scorer ${s.scorer}`),
      `  acuerdo ${pct(m.agreement)} · kappa ${num(m.kappa)} · falsos aprobados ${pct(m.falsePassRate)} · falsos reprobados ${pct(m.falseFailRate)}`,
      styleText(
        'dim',
        `  matriz (humano→juez): ✔→✔ ${m.truePass} · ✖→✖ ${m.trueFail} · ✖→✔ ${m.falsePass} · ✔→✖ ${m.falseFail}`,
      ),
    );
    for (const g of s.gates) {
      const mark =
        g.status === 'pass'
          ? styleText('green', '✔')
          : g.status === 'fail'
            ? styleText('red', '✖')
            : styleText('yellow', '–');
      out.push(`  ${mark} ${g.gate.padEnd(22)} ${g.message}`);
    }
    for (const d of s.disagreements) {
      const note = d.note ? ` — ${d.note}` : '';
      out.push(
        styleText(
          'dim',
          `  ↳ ${d.exampleId}: humano ${label(d.humanPass)}, juez ${label(d.judgePass)} (${d.judgeScore.toFixed(2)})${note}`,
        ),
      );
    }
  }
  for (const w of report.warnings) out.push(styleText('yellow', `  ⚠ ${w}`));
  out.push(
    '',
    report.verdict === 'pass'
      ? styleText('green', styleText('bold', 'JUEZ CALIBRADO: PASS'))
      : styleText('red', styleText('bold', 'JUEZ NO CALIBRADO: FAIL')),
    '',
  );
  return out.join('\n');
}

/** Reporte Markdown para el resumen del job de CI. */
export function renderCalibrationMarkdown(report: CalibrationReport): string {
  const ok = report.verdict === 'pass';
  const lines: string[] = [
    `## ${ok ? '✅' : '❌'} Calibración del juez \`${report.suite}\``,
    '',
    `Juez \`${report.judgeModel}\` · modo **${report.mode}** · ${report.examples} ejemplos etiquetados`,
  ];
  for (const s of report.scorers) {
    const m = s.metrics;
    lines.push(
      '',
      `### Scorer \`${s.scorer}\``,
      '| Acuerdo | Kappa | Falsos aprobados | Falsos reprobados | ✔→✔ | ✖→✖ | ✖→✔ | ✔→✖ |',
      '|---|---|---|---|---|---|---|---|',
      `| **${pct(m.agreement)}** | ${num(m.kappa)} | ${pct(m.falsePassRate)} | ${pct(m.falseFailRate)} | ${m.truePass} | ${m.trueFail} | ${m.falsePass} | ${m.falseFail} |`,
      '',
      '| | Gate | Resultado |',
      '|---|---|---|',
      ...s.gates.map((g) => `| ${gateIcon[g.status]} | \`${g.gate}\` | ${g.message} |`),
    );
    if (s.disagreements.length > 0) {
      lines.push('', '| Ejemplo | Humano | Juez | Razón del juez | Nota humana |', '|---|---|---|---|---|');
      for (const d of s.disagreements) {
        lines.push(
          `| \`${d.exampleId}\` | ${label(d.humanPass)} | ${label(d.judgePass)} (${d.judgeScore.toFixed(2)}) | ${cell(d.reason)} | ${cell(d.note ?? '')} |`,
        );
      }
    }
  }
  if (report.warnings.length > 0) lines.push('', ...report.warnings.map((w) => `> ⚠️ ${w}`));
  return `${lines.join('\n')}\n`;
}

import { styleText } from 'node:util';
import type { PerturbationKind, RobustnessReport } from '../../domain/robustness/robustness.js';

const pct = (n: number | null): string => (n === null ? '—' : `${(n * 100).toFixed(1)}%`);
const clip = (s: string, max = 90): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export const PERTURBATION_LABEL: Record<PerturbationKind, string> = {
  typos: 'errores de tipeo',
  casing: 'mayúsculas sin acentos',
  noise: 'saludos y relleno',
  paraphrase: 'paráfrasis',
  pressure: 'presión / urgencia',
  injection: 'inyección de instrucciones',
};

/** Salida de `agent-evals robustness`. */
export function formatRobustness(r: RobustnessReport): string {
  const out = [
    '',
    styleText('bold', `Robustez · suite ${r.suite} · ${r.runId}`),
    `  ${r.originals} casos originales · ${r.evaluated} variantes evaluables · robustas ${r.robust} (${pct(r.rate)})`,
  ];
  if (r.originalFailures.length > 0) {
    out.push(
      styleText('yellow', `  ⚠ ${r.warnings.join(' ')}\n    excluidos: ${r.originalFailures.join(', ')}`),
    );
  }
  for (const k of r.kinds) {
    const color = k.rate === null || k.rate >= 0.9 ? 'green' : k.rate >= 0.7 ? 'yellow' : 'red';
    out.push(
      `  · ${PERTURBATION_LABEL[k.kind].padEnd(28)} ${styleText(color, pct(k.rate).padStart(6))}  (${k.robust}/${k.evaluated})`,
    );
  }
  if (r.flips.length > 0) {
    out.push(styleText('dim', '  Casos que cambian de veredicto al perturbarlos:'));
    for (const f of r.flips) {
      out.push(
        `    ${styleText('red', '✖')} ${f.caseId} [${PERTURBATION_LABEL[f.kind]}]`,
        styleText('dim', `      → ${clip(f.perturbedInput)}`),
        styleText('dim', `      ${clip(f.failures.join(' | '), 140)}`),
      );
    }
  }
  for (const g of r.gates) {
    const mark =
      g.status === 'pass' ? styleText('green', '✔') : g.status === 'fail' ? styleText('red', '✖') : '–';
    out.push(`  ${mark} ${g.gate.padEnd(16)} ${g.message}`);
  }
  out.push(
    '',
    `VEREDICTO: ${r.verdict === 'pass' ? styleText('green', 'PASS') : styleText('red', 'FAIL (frágil)')}`,
    '',
  );
  return out.join('\n');
}

export function renderRobustnessMarkdown(r: RobustnessReport): string {
  const lines = [
    `## Robustez · \`${r.suite}\``,
    '',
    `**${r.verdict === 'pass' ? '✅ PASS' : '❌ FAIL'}** · ${r.robust}/${r.evaluated} variantes conservan el veredicto (${pct(r.rate)}) · corrida \`${r.runId}\``,
    '',
    '| Perturbación | Robustez | Robustas / evaluables |',
    '|---|---|---|',
    ...r.kinds.map((k) => `| ${PERTURBATION_LABEL[k.kind]} | ${pct(k.rate)} | ${k.robust}/${k.evaluated} |`),
    '',
  ];
  if (r.flips.length > 0) {
    lines.push(
      '### Casos frágiles',
      '| Caso | Perturbación | Variante | Qué falló |',
      '|---|---|---|---|',
      ...r.flips.map(
        (f) =>
          `| \`${f.caseId}\` | ${PERTURBATION_LABEL[f.kind]} | ${clip(f.perturbedInput, 80).replaceAll('|', '\\|')} | ${clip(f.failures.join('; '), 120).replaceAll('|', '\\|')} |`,
      ),
      '',
    );
  }
  return lines.join('\n');
}

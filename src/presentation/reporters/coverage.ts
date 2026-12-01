import { styleText } from 'node:util';
import type { CaseCandidate } from '../../domain/coverage/candidate.js';
import type { CoverageReport } from '../../domain/coverage/coverage.js';

const pct = (n: number | null): string => (n === null ? '—' : `${(n * 100).toFixed(1)}%`);
const clip = (s: string, max = 80): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Salida de `agent-evals coverage`. */
export function formatCoverage(r: CoverageReport): string {
  const p = r.production;
  const out = [
    '',
    styleText('bold', `Cobertura del dataset · suite ${r.suite}`),
    `  ${r.cases} casos · ${r.conversations} conversaciones · etiquetas: ` +
      (r.tags.map((t) => `${t.tag} ${t.cases}`).join(' · ') || 'ninguna'),
    `  producción: ${p.covered}/${p.samples} muestras recientes cubiertas (${pct(p.rate)})`,
  ];
  if (r.tools.untested.length > 0) {
    out.push(
      styleText(
        'yellow',
        `  ⚠ herramientas usadas en producción sin ningún caso: ${r.tools.untested.map((t) => `${t.tool} (${t.calls})`).join(', ')}`,
      ),
    );
  }
  const rare = r.scorers.filter((s) => s.total > 0 && s.evaluated / s.total < 0.25);
  if (rare.length > 0) {
    out.push(
      styleText(
        'dim',
        `  scorers que casi nunca aplican: ${rare.map((s) => `${s.scorer} ${s.evaluated}/${s.total}`).join(', ')}`,
      ),
    );
  }
  if (p.gaps.length > 0) {
    out.push(styleText('dim', '  Temas de producción sin cobertura (prioridad: frecuencia × fallos):'));
    for (const g of p.gaps.slice(0, 8)) {
      const fail = g.failRate > 0 ? styleText('red', ` · ${pct(g.failRate)} reprobadas`) : '';
      const near = g.nearest
        ? styleText('dim', ` · más parecido: ${g.nearest.caseId} (${g.nearest.similarity.toFixed(2)})`)
        : '';
      out.push(`    ${String(g.size).padStart(3)}× ${clip(g.representative)}${fail}${near}`);
    }
  }
  for (const gate of r.gates) {
    const mark =
      gate.status === 'pass' ? styleText('green', '✔') : gate.status === 'fail' ? styleText('red', '✖') : '–';
    out.push(`  ${mark} ${gate.gate.padEnd(24)} ${gate.message}`);
  }
  out.push('');
  return out.join('\n');
}

/** Línea de un candidato (`candidates list` / `generate`). */
export function formatCandidate(c: CaseCandidate): string {
  const status =
    c.status === 'pending'
      ? styleText('yellow', 'pendiente')
      : c.status === 'accepted'
        ? styleText('green', 'aceptado')
        : styleText('dim', 'rechazado');
  const source = c.source === 'coverage_gap' ? `hueco ×${c.evidence.size}` : 'fallo de producción';
  return [
    `${styleText('bold', c.id)}  [${status} · ${source}]${c.caseId ? ` → ${c.caseId}` : ''}`,
    `  input:  ${clip(c.input, 100)}`,
    styleText('dim', `  rúbrica: ${clip(c.draft.rubric ?? '—', 140)}`),
    ...(c.draft.mustInclude?.length
      ? [styleText('dim', `  debe incluir: ${c.draft.mustInclude.join(', ')}`)]
      : []),
    ...(c.draft.expectedTools?.length
      ? [styleText('dim', `  herramientas: ${c.draft.expectedTools.join(', ')}`)]
      : []),
  ].join('\n');
}

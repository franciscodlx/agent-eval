import { styleText } from 'node:util';
import type { QueueItem, ReviewReason, ReviewStats } from '../../domain/review/review.js';

const pct = (n: number | null): string => (n === null ? '—' : `${(n * 100).toFixed(1)}%`);
const clip = (s: string, max: number): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export const REASON_LABEL: Record<ReviewReason, string> = {
  auto_fail: 'reprobada',
  borderline: 'dudosa',
  audit: 'auditoría',
  manual: 'manual',
};

/** Salida de `agent-evals review stats`. */
export function formatReviewStats(s: ReviewStats): string {
  const a = s.agreement;
  const e = s.escape;
  const reasons = (counts: Readonly<Record<ReviewReason, number>>): string =>
    (Object.keys(REASON_LABEL) as ReviewReason[])
      .filter((r) => counts[r] > 0)
      .map((r) => `${REASON_LABEL[r]} ${counts[r]}`)
      .join(' · ') || 'ninguna';
  const out = [
    '',
    styleText('bold', `Revisión humana · suite ${s.suite}`),
    `  revisadas: ${s.reviewed} (${reasons(s.reviewedByReason)})`,
    `  pendientes: ${s.pending} (${reasons(s.pendingByReason)})`,
    `  acuerdo humano vs automático: ${pct(a.agreement)} · kappa ${a.kappa?.toFixed(2) ?? '—'} · ` +
      `falsos aprobados ${a.falsePass} · falsos reprobados ${a.falseFail}`,
    `  fugas (auditoría aleatoria): ${e.escaped}/${e.n} = ${pct(e.rate)}` +
      (e.interval ? ` · IC95% [${pct(e.interval.low)}, ${pct(e.interval.high)}]` : ''),
  ];
  for (const g of s.gates) {
    const mark =
      g.status === 'pass'
        ? styleText('green', '✔')
        : g.status === 'fail'
          ? styleText('red', '✖')
          : styleText('yellow', '–');
    out.push(`  ${mark} ${g.gate.padEnd(18)} ${g.message}`);
  }
  out.push('');
  return out.join('\n');
}

/** Salida de `agent-evals review queue`. */
export function formatQueue(items: readonly QueueItem[]): string {
  if (items.length === 0) return 'Cola vacía: no hay muestras pendientes de revisión.';
  return items
    .map(({ sample, reason }) => {
      const failed = sample.scores
        .filter((x) => !x.passed && x.skipped !== true)
        .map((x) => `${x.scorer} ${x.value.toFixed(2)}`)
        .join(', ');
      return [
        `${styleText('bold', sample.id)}  [${REASON_LABEL[reason]}]${failed ? styleText('red', `  ✖ ${failed}`) : ''}`,
        styleText('dim', `  in:  ${clip(sample.input, 100)}`),
        styleText('dim', `  out: ${clip(sample.output, 100)}`),
      ].join('\n');
    })
    .join('\n');
}

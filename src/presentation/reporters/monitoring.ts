import { styleText } from 'node:util';
import type { ProductionHealth } from '../../domain/production/drift.js';

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;
const STATUS = {
  ok: () => styleText('green', 'OK'),
  alert: () => styleText('red', styleText('bold', 'ALERTA')),
  insufficient_data: () => styleText('yellow', 'DATOS INSUFICIENTES'),
} as const;

/** Salida de `agent-evals monitor`. */
export function formatHealth(h: ProductionHealth): string {
  const out = [
    '',
    styleText('bold', `Producción · suite ${h.suite} · ${STATUS[h.status]()}`),
    `  ventana actual: ${h.current.n} muestras · pass rate ${pct(h.current.passRate)}` +
      (h.previous ? ` · anterior ${pct(h.previous.passRate)} (${h.previous.n})` : ' · sin ventana anterior'),
    ...h.current.scorers.map((s) => {
      const prev = h.previous?.scorers.find((p) => p.scorer === s.scorer);
      const delta = prev ? ` (antes ${prev.mean.toFixed(3)})` : '';
      return styleText('dim', `  · ${s.scorer.padEnd(16)} media ${s.mean.toFixed(3)}${delta}`);
    }),
  ];
  for (const c of h.checks) {
    const mark =
      c.status === 'pass'
        ? styleText('green', '✔')
        : c.status === 'fail'
          ? styleText('red', '✖')
          : styleText('yellow', '–');
    out.push(`  ${mark} ${c.gate.padEnd(24)} ${c.message}`);
  }
  out.push('');
  return out.join('\n');
}

/** Estadística mínima y pura para resúmenes de corridas. */

export const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((acc, v) => acc + v, 0) / values.length;

/** Percentil por rango más cercano (p en [0,100]). Devuelve 0 para listas vacías. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)] ?? 0;
}

export const round = (value: number, decimals = 4): number => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

/** Variación relativa en %, o null si la base es 0 (no comparable). */
export const pctChange = (base: number, current: number): number | null =>
  base === 0 ? null : ((current - base) / base) * 100;

/** Resultado de un scorer sobre un caso. `value` siempre normalizado a [0,1]. */
export interface Score {
  readonly scorer: string;
  readonly value: number;
  readonly passed: boolean;
  readonly reason: string;
  /** El scorer no aplicaba al caso (faltan expectativas): no cuenta para el veredicto. */
  readonly skipped?: boolean;
}

export const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

export const skipped = (scorer: string, reason: string): Score => ({
  scorer,
  value: 0,
  passed: true,
  reason,
  skipped: true,
});

export const fromRatio = (scorer: string, ratio: number, threshold: number, reason: string): Score => {
  const value = clamp01(ratio);
  return { scorer, value, passed: value >= threshold, reason };
};

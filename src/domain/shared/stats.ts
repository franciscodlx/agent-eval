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

/** Intervalo de Wilson al 95%: honesto con muestras pequeñas (no da [0,0] con 0 de 10). */
export function wilsonInterval(successes: number, n: number, z = 1.96): { low: number; high: number } | null {
  if (n === 0) return null;
  const p = successes / n;
  const z2 = z * z;
  const center = (p + z2 / (2 * n)) / (1 + z2 / n);
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return { low: round(Math.max(0, center - margin)), high: round(Math.min(1, center + margin)) };
}

/** PRNG determinista (mulberry32): análisis estadísticos reproducibles entre ejecuciones. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Test exacto de McNemar (binomial, dos colas) sobre los pares discordantes: `b` casos donde
 * solo A aprueba y `c` donde solo B aprueba. Los pares concordantes no aportan información.
 */
export function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  // Suma de C(n, i) / 2^n para i ≤ k, en espacio logarítmico para evitar desbordes.
  let logC = 0; // log C(n, 0)
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    tail += Math.exp(logC - n * Math.LN2);
  }
  return round(Math.min(1, 2 * tail), 6);
}

/**
 * Bootstrap de la media de diferencias pareadas (percentiles 2.5/97.5). Con semilla fija el
 * intervalo es reproducible: el mismo par de corridas siempre da el mismo reporte.
 */
export function bootstrapMeanCI(
  diffs: readonly number[],
  options: { iterations?: number; seed?: number } = {},
): { mean: number; low: number; high: number } | null {
  if (diffs.length === 0) return null;
  const iterations = options.iterations ?? 2_000;
  const random = seededRandom(options.seed ?? 42);
  const means: number[] = [];
  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    for (let draw = diffs.length; draw > 0; draw--) sum += diffs[Math.floor(random() * diffs.length)] ?? 0;
    means.push(sum / diffs.length);
  }
  means.sort((x, y) => x - y);
  const at = (q: number): number => means[Math.min(means.length - 1, Math.floor(q * means.length))] ?? 0;
  return { mean: round(mean(diffs)), low: round(at(0.025)), high: round(at(0.975)) };
}

/**
 * Hash de 32 bits sin signo: FNV-1a + finalizador fmix32 (MurmurHash3). Sin la mezcla final,
 * textos parecidos (`smp_0001`, `smp_0002`…) caen en la misma franja. Sirve como semilla
 * determinista (auditoría aleatoria, perturbaciones reproducibles).
 */
export function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

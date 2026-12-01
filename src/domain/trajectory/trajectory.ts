import type { ToolCall } from '../agent/agent-output.js';

/**
 * Evaluación de la trayectoria del agente: no solo *qué* respondió, sino *cómo* llegó.
 * Un agente puede dar el texto correcto habiendo hecho algo indebido (reembolsar antes de
 * verificar) o desperdiciando pasos (consultar dos veces lo mismo). Eso solo se ve aquí.
 */

export interface TrajectoryStep {
  readonly tool: string;
  /**
   * Subconjunto de argumentos que deben coincidir. Solo se comparan las claves indicadas;
   * los textos se comparan sin mayúsculas, acentos ni espacios extremos.
   */
  readonly args?: Readonly<Record<string, unknown>>;
}

/**
 * - `strict`: exactamente estos pasos, en este orden, sin llamadas extra.
 * - `in_order`: estos pasos en este orden; se toleran llamadas intermedias (default).
 * - `any_order`: todos estos pasos, en cualquier orden.
 */
export type TrajectoryOrder = 'strict' | 'in_order' | 'any_order';

export interface ExpectedTrajectory {
  readonly steps: readonly TrajectoryStep[];
  readonly order?: TrajectoryOrder;
  /** Presupuesto de llamadas a herramientas para el caso. */
  readonly maxSteps?: number;
  /** Por defecto repetir una llamada idéntica (misma herramienta y argumentos) es un defecto. */
  readonly allowRedundant?: boolean;
}

export interface TrajectoryResult {
  /** Pasos esperados encontrados según el modo de orden. */
  readonly matched: number;
  readonly expected: number;
  readonly steps: number;
  readonly redundant: number;
  /** Problemas en lenguaje claro (vacío = trayectoria correcta). */
  readonly problems: readonly string[];
  readonly value: number;
  readonly passed: boolean;
}

const normalize = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');

/** ¿`actual` contiene a `expected`? Objetos: subconjunto de claves (recursivo); textos normalizados. */
export function valueMatches(expected: unknown, actual: unknown): boolean {
  if (typeof expected === 'string' && typeof actual === 'string') {
    return normalize(expected) === normalize(actual);
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((e, i) => valueMatches(e, actual[i]))
    );
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
    const record = actual as Record<string, unknown>;
    return Object.entries(expected).every(([k, v]) => valueMatches(v, record[k]));
  }
  return Object.is(expected, actual);
}

export const stepMatches = (step: TrajectoryStep, call: ToolCall): boolean =>
  step.tool === call.name && (step.args === undefined || valueMatches(step.args, call.input));

/** JSON con claves ordenadas: dos llamadas con los mismos argumentos producen la misma firma. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

/** Llamadas idénticas a una anterior (misma herramienta y argumentos). */
export function countRedundant(calls: readonly ToolCall[]): number {
  const seen = new Set<string>();
  let redundant = 0;
  for (const c of calls) {
    const key = `${c.name}:${canonical(c.input)}`;
    if (seen.has(key)) redundant++;
    else seen.add(key);
  }
  return redundant;
}

export const describeStep = (step: TrajectoryStep): string =>
  step.args === undefined
    ? step.tool
    : `${step.tool}(${Object.entries(step.args)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(', ')})`;

/** Subsecuencia: el emparejamiento voraz más temprano es óptimo. Devuelve los índices no encontrados. */
function matchInOrder(steps: readonly TrajectoryStep[], calls: readonly ToolCall[]): number[] {
  const missing: number[] = [];
  let cursor = 0;
  steps.forEach((step, i) => {
    let found = -1;
    for (let j = cursor; j < calls.length; j++) {
      const call = calls[j];
      if (call && stepMatches(step, call)) {
        found = j;
        break;
      }
    }
    if (found === -1) missing.push(i);
    else cursor = found + 1;
  });
  return missing;
}

/**
 * Emparejamiento bipartito máximo (Kuhn): cada paso necesita una llamada distinta. El voraz
 * falla si un paso genérico "roba" la llamada que necesitaba uno más específico.
 */
function matchAnyOrder(steps: readonly TrajectoryStep[], calls: readonly ToolCall[]): number[] {
  const owner: (number | undefined)[] = calls.map(() => undefined);
  const tryAssign = (i: number, visited: Set<number>): boolean => {
    const step = steps[i];
    if (!step) return false;
    for (let j = 0; j < calls.length; j++) {
      const call = calls[j];
      if (!call || visited.has(j) || !stepMatches(step, call)) continue;
      visited.add(j);
      const current = owner[j];
      if (current === undefined || tryAssign(current, visited)) {
        owner[j] = i;
        return true;
      }
    }
    return false;
  };
  return steps.flatMap((_, i) => (tryAssign(i, new Set()) ? [] : [i]));
}

/**
 * Alineamiento por subsecuencia común más larga (LCS): identifica qué llamadas sobran y qué
 * pasos faltan aunque haya una llamada insertada al principio (un diff posicional culparía a
 * todas las siguientes).
 */
function alignStrict(
  steps: readonly TrajectoryStep[],
  calls: readonly ToolCall[],
): { matched: number; problems: string[] } {
  const n = steps.length;
  const m = calls.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const at = (i: number, j: number): number => lcs[i]?.[j] ?? 0;
  const matches = (i: number, j: number): boolean => {
    const step = steps[i];
    const call = calls[j];
    return step !== undefined && call !== undefined && stepMatches(step, call);
  };
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const row = lcs[i];
      if (row) row[j] = matches(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const problems: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const step = steps[i];
    const call = calls[j];
    if (i < n && j < m && matches(i, j)) {
      i++;
      j++;
    } else if (step && call?.name === step.tool && at(i + 1, j + 1) === at(i, j)) {
      problems.push(`paso ${i + 1}: ${describeStep(step)} con argumentos distintos`);
      i++;
      j++;
    } else if (call && (i >= n || at(i, j + 1) >= at(i + 1, j))) {
      problems.push(`llamada inesperada ${call.name} (posición ${j + 1})`);
      j++;
    } else if (step) {
      problems.push(`paso ${i + 1}: falta ${describeStep(step)}`);
      i++;
    }
  }
  return { matched: at(0, 0), problems };
}

/**
 * Puntúa una trayectoria. `value` = fracción de pasos encontrados; si además hay defectos de
 * forma (llamadas extra en `strict`, presupuesto excedido o llamadas repetidas) se limita a 0.5:
 * el resultado puede ser correcto, pero el camino no lo es.
 */
export function evaluateTrajectory(
  expected: ExpectedTrajectory,
  calls: readonly ToolCall[],
): TrajectoryResult {
  const order = expected.order ?? 'in_order';
  const redundant = countRedundant(calls);
  const problems: string[] = [];
  let matched: number;

  if (order === 'strict') {
    const aligned = alignStrict(expected.steps, calls);
    matched = aligned.matched;
    problems.push(...aligned.problems);
  } else {
    const missing =
      order === 'any_order' ? matchAnyOrder(expected.steps, calls) : matchInOrder(expected.steps, calls);
    matched = expected.steps.length - missing.length;
    for (const i of missing) {
      const step = expected.steps[i];
      if (!step) continue;
      const previous = expected.steps[i - 1];
      problems.push(
        calls.some((c) => stepMatches(step, c))
          ? `${describeStep(step)} fuera de orden${previous ? `: debe ir después de ${previous.tool}` : ''}`
          : calls.some((c) => c.name === step.tool)
            ? `${describeStep(step)} con argumentos distintos`
            : `falta ${describeStep(step)}`,
      );
    }
  }

  // Defectos de forma: el resultado puede ser correcto, pero el camino no. Las llamadas extra
  // en `strict` ya se describen en el alineamiento; aquí solo limitan el valor.
  const overBudget = expected.maxSteps !== undefined && calls.length > expected.maxSteps;
  const wasteful = expected.allowRedundant !== true && redundant > 0;
  if (overBudget) problems.push(`${calls.length} llamadas (máx ${expected.maxSteps ?? 0})`);
  if (wasteful) problems.push(`${redundant} llamada(s) repetida(s)`);
  const shapeDefect = overBudget || wasteful || (order === 'strict' && calls.length > expected.steps.length);

  const total = expected.steps.length;
  const ratio = total === 0 ? 1 : matched / total;
  return {
    matched,
    expected: total,
    steps: calls.length,
    redundant,
    problems,
    value: shapeDefect ? Math.min(ratio, 0.5) : ratio,
    passed: problems.length === 0,
  };
}

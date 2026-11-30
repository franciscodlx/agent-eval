/** Resultado de una regla de aceptación (gates de regresión y de calibración del juez). */
export type GateStatus = 'pass' | 'fail' | 'skipped';

export interface GateResult {
  readonly gate: string;
  readonly status: GateStatus;
  readonly actual: number | null;
  readonly limit: number;
  readonly message: string;
}

export const verdictOf = (gates: readonly GateResult[]): 'pass' | 'fail' =>
  gates.some((g) => g.status === 'fail') ? 'fail' : 'pass';

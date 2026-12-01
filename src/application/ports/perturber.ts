import type { PerturbationKind } from '../../domain/robustness/robustness.js';

/**
 * Genera variantes de un mensaje con el mismo significado. El adaptador por reglas es
 * determinista (CI sin secretos); el de Claude parafrasea de verdad en modo live.
 */
export interface Perturber {
  readonly name: string;
  perturb(text: string, kind: PerturbationKind, seed: number): Promise<string>;
}

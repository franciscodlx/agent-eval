import type { CalibrationExample } from '../../domain/calibration/calibration.js';
import type { EvalCase, Dataset } from '../../domain/dataset/eval-case.js';
import type { Experiment } from '../../domain/experiment/experiment.js';
import type { ProductionSample } from '../../domain/production/production-sample.js';
import type { EvalRun, RunMode } from '../../domain/run/eval-run.js';
import type { SuiteDefinition } from '../../domain/suite/suite.js';

export interface RunRepository {
  save(run: EvalRun): Promise<void>;
  findById(id: string): Promise<EvalRun | null>;
  /** Más recientes primero. */
  list(filter?: { suite?: string; limit?: number }): Promise<EvalRun[]>;
}

/** Baselines versionados junto al código (se commitean): el CI compara contra ellos sin base de datos. */
export interface BaselineStore {
  get(suite: string, mode: RunMode): Promise<EvalRun | null>;
  save(run: EvalRun): Promise<void>;
}

export interface SuiteRepository {
  list(): Promise<SuiteDefinition[]>;
  get(name: string): Promise<SuiteDefinition>;
  loadDataset(suite: SuiteDefinition): Promise<Dataset>;
  appendCase(suite: SuiteDefinition, evalCase: EvalCase): Promise<void>;
  /** Ejemplos etiquetados por humanos (`suite.calibration.dataset`). */
  loadCalibration(suite: SuiteDefinition): Promise<CalibrationExample[]>;
  /** Agrega ejemplos etiquetados al set de calibración (los ids deben ser nuevos). */
  appendCalibration(suite: SuiteDefinition, examples: readonly CalibrationExample[]): Promise<void>;
}

export interface SampleRepository {
  save(sample: ProductionSample): Promise<void>;
  findById(id: string): Promise<ProductionSample | null>;
  /** Más recientes primero. */
  list(filter?: { suite?: string; limit?: number }): Promise<ProductionSample[]>;
}

export interface ExperimentRepository {
  save(experiment: Experiment): Promise<void>;
  findById(id: string): Promise<Experiment | null>;
  /** Más recientes primero. */
  list(filter?: { suite?: string; limit?: number }): Promise<Experiment[]>;
}

import { assessDrift, DEFAULT_MONITORING, type ProductionHealth } from '../../domain/production/drift.js';
import type { EvalMetrics } from '../ports/metrics.js';
import type { SampleRepository, SuiteRepository } from '../ports/repositories.js';

/**
 * Salud del agente en producción: drift de la ventana reciente de muestras frente a la anterior.
 * Lo consumen el dashboard, `agent-evals monitor` (cron / job programado) y la métrica de estado.
 */
export class MonitorProduction {
  constructor(
    private readonly suites: SuiteRepository,
    private readonly samples: SampleRepository,
    private readonly metrics: EvalMetrics,
  ) {}

  async health(suiteName: string): Promise<ProductionHealth> {
    const suite = await this.suites.get(suiteName);
    const window = suite.monitoring?.window ?? DEFAULT_MONITORING.window;
    // Dos ventanas bastan para el veredicto; la serie del gráfico usa las mismas muestras.
    const samples = await this.samples.list({ suite: suite.name, limit: window * 2 });
    const health = assessDrift(suite.name, samples, suite.monitoring);
    this.metrics.productionHealth({ suite: suite.name, status: health.status });
    return health;
  }

  async overview(): Promise<ProductionHealth[]> {
    const suites = await this.suites.list();
    return Promise.all(suites.map((s) => this.health(s.name)));
  }
}

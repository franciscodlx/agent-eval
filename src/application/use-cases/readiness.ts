/**
 * Readiness: ¿puede esta instancia atender tráfico ahora? Distinto de liveness (`/healthz`: el
 * proceso responde). Si la base de datos no contesta, el orquestador deja de enviarle tráfico
 * pero no reinicia el pod: reiniciar no arregla una base de datos caída.
 */

export interface DependencyCheck {
  readonly name: string;
  check(): Promise<void>;
}

export interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly latencyMs: number;
  /** Mensaje corto y genérico: la respuesta es pública (las probes no se autentican). */
  readonly error?: string;
}

export interface ReadinessReport {
  readonly ready: boolean;
  readonly draining: boolean;
  readonly checks: readonly CheckResult[];
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`sin respuesta en ${ms} ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });

export class Readiness {
  private draining = false;

  constructor(
    private readonly checks: readonly DependencyCheck[],
    private readonly now: () => number = () => performance.now(),
    private readonly timeoutMs = 2_000,
  ) {}

  /** Al recibir SIGTERM: deja de declararse lista para que el balanceador drene las conexiones. */
  startDraining(): void {
    this.draining = true;
  }

  async report(): Promise<ReadinessReport> {
    const checks = await Promise.all(
      this.checks.map(async (c): Promise<CheckResult> => {
        const t0 = this.now();
        try {
          await withTimeout(c.check(), this.timeoutMs);
          return { name: c.name, ok: true, latencyMs: Math.round(this.now() - t0) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            name: c.name,
            ok: false,
            latencyMs: Math.round(this.now() - t0),
            // Solo la primera línea y acotada: no filtrar cadenas de conexión ni stacks.
            error: message
              .split('\n')[0]
              ?.replace(/postgres(ql)?:\/\/\S+/g, 'postgres://***')
              .slice(0, 120),
          };
        }
      }),
    );
    return { ready: !this.draining && checks.every((c) => c.ok), draining: this.draining, checks };
  }
}

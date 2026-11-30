export type SpanAttributes = Record<string, string | number | boolean | undefined>;

export interface SpanHandle {
  readonly traceId: string;
  setAttributes(attributes: SpanAttributes): void;
  recordError(error: unknown): void;
}

/**
 * Abstracción mínima de trazas: la aplicación no conoce OpenTelemetry. El adaptador real
 * exporta por OTLP; en tests se usa uno en memoria.
 */
export interface Telemetry {
  /** Abre un span nuevo como raíz de traza (un caso = una traza). */
  rootSpan<T>(name: string, attributes: SpanAttributes, fn: (span: SpanHandle) => Promise<T>): Promise<T>;
  span<T>(name: string, attributes: SpanAttributes, fn: (span: SpanHandle) => Promise<T>): Promise<T>;
  /** Si el contenido (prompts/respuestas) puede ir a los spans. */
  readonly captureContent: boolean;
}

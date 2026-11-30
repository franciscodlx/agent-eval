import { ROOT_CONTEXT, SpanStatusCode, context, type Span, type Tracer } from '@opentelemetry/api';
import type { SpanAttributes, SpanHandle, Telemetry } from '../../application/ports/telemetry.js';

const clean = (attrs: SpanAttributes): Record<string, string | number | boolean> =>
  Object.fromEntries(
    Object.entries(attrs).filter((e): e is [string, string | number | boolean] => e[1] !== undefined),
  );

const handle = (span: Span): SpanHandle => ({
  traceId: span.spanContext().traceId,
  setAttributes: (attrs) => span.setAttributes(clean(attrs)),
  recordError: (error) => {
    span.recordException(error instanceof Error ? error : new Error(String(error)));
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: error instanceof Error ? error.message : String(error),
    });
  },
});

/** Adaptador del puerto Telemetry sobre la API de OpenTelemetry. */
export class OtelTelemetry implements Telemetry {
  constructor(
    private readonly tracer: Tracer,
    readonly captureContent: boolean,
  ) {}

  rootSpan<T>(name: string, attributes: SpanAttributes, fn: (span: SpanHandle) => Promise<T>): Promise<T> {
    return context.with(ROOT_CONTEXT, () => this.span(name, attributes, fn));
  }

  span<T>(name: string, attributes: SpanAttributes, fn: (span: SpanHandle) => Promise<T>): Promise<T> {
    return this.tracer.startActiveSpan(name, { attributes: clean(attributes) }, async (span) => {
      try {
        return await fn(handle(span));
      } catch (error) {
        handle(span).recordError(error);
        throw error;
      } finally {
        span.end();
      }
    });
  }
}

import { randomBytes } from 'node:crypto';
import type { SpanAttributes, SpanHandle, Telemetry } from '../../application/ports/telemetry.js';

export interface RecordedSpan {
  readonly name: string;
  readonly traceId: string;
  attributes: SpanAttributes;
  error?: string;
}

/** Telemetry en memoria para tests: registra spans sin depender de OpenTelemetry. */
export class RecordingTelemetry implements Telemetry {
  readonly spans: RecordedSpan[] = [];
  private currentTrace: string | null = null;

  constructor(readonly captureContent = false) {}

  async rootSpan<T>(
    name: string,
    attributes: SpanAttributes,
    fn: (span: SpanHandle) => Promise<T>,
  ): Promise<T> {
    const previous = this.currentTrace;
    this.currentTrace = randomBytes(16).toString('hex');
    try {
      return await this.span(name, attributes, fn);
    } finally {
      this.currentTrace = previous;
    }
  }

  async span<T>(name: string, attributes: SpanAttributes, fn: (span: SpanHandle) => Promise<T>): Promise<T> {
    const record: RecordedSpan = {
      name,
      traceId: this.currentTrace ?? 'no-trace',
      attributes: { ...attributes },
    };
    this.spans.push(record);
    return fn({
      traceId: record.traceId,
      setAttributes: (a) => Object.assign(record.attributes, a),
      recordError: (e) => {
        record.error = e instanceof Error ? e.message : String(e);
      },
    });
  }
}

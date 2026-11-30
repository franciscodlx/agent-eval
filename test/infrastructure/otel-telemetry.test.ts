import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterAll, describe, expect, it } from 'vitest';
import { OtelTelemetry } from '../../src/infrastructure/telemetry/otel-telemetry.js';
import { setupTracing } from '../../src/infrastructure/telemetry/tracing.js';

describe('OtelTelemetry', () => {
  const exporter = new InMemorySpanExporter();
  const tracing = setupTracing({ serviceName: 'test', serviceVersion: '0', extraExporter: exporter });
  const telemetry = new OtelTelemetry(trace.getTracer('test'), false);
  afterAll(() => tracing.shutdown());

  it('cada rootSpan abre una traza nueva y los hijos cuelgan de ella', async () => {
    const ids = await Promise.all(
      ['a', 'b'].map((id) =>
        telemetry.rootSpan('eval.case', { 'eval.case.id': id, omitido: undefined }, (root) =>
          telemetry.span('agent.invoke', {}, () => Promise.resolve(root.traceId)),
        ),
      ),
    );
    await tracing.provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(new Set(ids).size).toBe(2);
    const child = spans.find((s) => s.name === 'agent.invoke' && s.spanContext().traceId === ids[0]);
    const root = spans.find((s) => s.name === 'eval.case' && s.spanContext().traceId === ids[0]);
    expect(child?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
    expect(root?.attributes).toEqual({ 'eval.case.id': 'a' });
  });

  it('marca el span con error y propaga la excepción', async () => {
    await expect(telemetry.span('falla', {}, () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await tracing.provider.forceFlush();
    expect(exporter.getFinishedSpans().find((s) => s.name === 'falla')?.status.code).toBe(2);
  });
});

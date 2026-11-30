import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

export interface TracingConfig {
  readonly serviceName: string;
  readonly serviceVersion: string;
  /** Base OTLP/HTTP (p. ej. http://localhost:4318). Sin valor: se generan trazas pero no se exportan. */
  readonly otlpEndpoint?: string;
  /** Exportador adicional (tests). */
  readonly extraExporter?: SpanExporter;
}

export interface Tracing {
  readonly provider: TracerProvider;
  readonly exporting: boolean;
  shutdown(): Promise<void>;
}

/**
 * Registra el proveedor global de trazas. Debe llamarse antes de crear el cliente de Claude
 * para que los spans del SDK cuelguen de los nuestros en la misma traza.
 */
export function setupTracing(config: TracingConfig): Tracing {
  const processors: SpanProcessor[] = [];
  if (config.otlpEndpoint) {
    const url = `${config.otlpEndpoint.replace(/\/$/, '')}/v1/traces`;
    processors.push(new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url }) }));
  }
  if (config.extraExporter) processors.push(new BatchSpanProcessor({ exporter: config.extraExporter }));

  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.serviceName,
      [ATTR_SERVICE_VERSION]: config.serviceVersion,
    }),
    spanProcessors: processors,
  });

  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);

  return {
    provider,
    exporting: processors.length > 0,
    async shutdown() {
      await provider.forceFlush();
      await provider.shutdown();
    },
  };
}

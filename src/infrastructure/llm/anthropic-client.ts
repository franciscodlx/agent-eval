import Anthropic from '@anthropic-ai/sdk';
import type { TracerProvider } from '@opentelemetry/api';

export interface AnthropicClientOptions {
  readonly tracerProvider: TracerProvider;
  readonly captureContent: boolean;
}

/**
 * Cliente único de la API de Claude. El SDK emite sus propios spans (`anthropic.messages.create`)
 * que cuelgan de los nuestros, así una traza muestra caso → agente → llamadas al modelo → juez.
 */
export function createAnthropicClient({ tracerProvider, captureContent }: AnthropicClientOptions): Anthropic {
  return new Anthropic({
    maxRetries: 3,
    openTelemetry: {
      tracerProvider,
      traces: { contentMode: captureContent ? 'content' : 'metadata_only' },
    },
  });
}

/** Ante una negativa por políticas, la API reintenta en otro modelo según la categoría. */
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

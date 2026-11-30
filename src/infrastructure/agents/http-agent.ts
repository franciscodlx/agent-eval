import { z } from 'zod';
import type { AgentOutput } from '../../domain/agent/agent-output.js';
import type { AgentUnderTest } from '../../application/ports/agent.js';

const ResponseSchema = z.object({
  output: z.string(),
  toolCalls: z.array(z.object({ name: z.string(), input: z.unknown() })).default([]),
  usage: z
    .object({ inputTokens: z.number(), outputTokens: z.number() })
    .default({ inputTokens: 0, outputTokens: 0 }),
  costUsd: z.number().default(0),
});

/**
 * Evalúa cualquier agente expuesto por HTTP: POST {input} → {output, toolCalls?, usage?, costUsd?}.
 * Propaga `traceparent` (lo inyecta el fetch instrumentado si existe) para unir trazas.
 */
export class HttpAgent implements AgentUnderTest {
  readonly name: string;

  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
  ) {
    this.name = `http:${new URL(url).host}`;
  }

  async invoke(input: string, signal?: AbortSignal): Promise<AgentOutput> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`El agente HTTP respondió ${response.status}`);
    const body = ResponseSchema.parse(await response.json());
    return { text: body.output, toolCalls: body.toolCalls, usage: body.usage, costUsd: body.costUsd };
  }
}

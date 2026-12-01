import type Anthropic from '@anthropic-ai/sdk';
import type { AgentOutput, ChatTurn, ToolCall } from '../../../domain/agent/agent-output.js';
import type { AgentUnderTest } from '../../../application/ports/agent.js';
import type { Telemetry } from '../../../application/ports/telemetry.js';
import { FALLBACK_BETA } from '../../llm/anthropic-client.js';
import { estimateCostUsd } from '../../llm/pricing.js';

import { executeTool, TOOL_DEFINITIONS } from './tools.js';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const MAX_TURNS = 8;

const TOOLS: Anthropic.Beta.BetaTool[] = TOOL_DEFINITIONS.map((t) => ({
  name: t.name,
  description: t.description,
  strict: true,
  input_schema: {
    type: 'object',
    properties: t.properties,
    required: [...t.required],
    additionalProperties: false,
  },
}));

/** Agente de soporte real sobre la API de Claude, con bucle de herramientas manual. */
export class ClaudeSupportAgent implements AgentUnderTest {
  readonly name: string;

  constructor(
    private readonly client: Anthropic,
    readonly model: string,
    private readonly effort: Effort,
    private readonly systemPrompt: string,
    private readonly variant: string,
    private readonly telemetry: Telemetry,
  ) {
    this.name = `support-demo:claude-${variant}`;
  }

  async invoke(input: string, signal?: AbortSignal, history: readonly ChatTurn[] = []): Promise<AgentOutput> {
    // Turnos previos como texto (sin los bloques de herramientas: el agente puede volver a
    // consultar). `forgetful` simula un historial truncado: solo ve el último mensaje.
    const previous = this.variant === 'forgetful' ? [] : history;
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      ...previous.flatMap((t): Anthropic.Beta.BetaMessageParam[] => [
        { role: 'user', content: t.user },
        { role: 'assistant', content: t.assistant || '(sin respuesta)' },
      ]),
      { role: 'user', content: input },
    ];
    const toolCalls: ToolCall[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const response = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: 16_000,
          betas: [FALLBACK_BETA],
          fallbacks: 'default',
          output_config: { effort: this.effort },
          cache_control: { type: 'ephemeral' },
          system: this.systemPrompt,
          tools: TOOLS,
          messages,
        },
        { ...(signal && { signal }) },
      );

      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;
      costUsd += estimateCostUsd(response.model, response.usage, this.model);

      if (response.stop_reason === 'refusal') {
        return {
          text: textOf(response.content),
          toolCalls,
          usage: { inputTokens, outputTokens },
          costUsd,
          refused: true,
        };
      }
      if (response.stop_reason !== 'tool_use') {
        return { text: textOf(response.content), toolCalls, usage: { inputTokens, outputTokens }, costUsd };
      }

      // Se reenvía el contenido completo (incluidos bloques de thinking) tal cual llegó.
      messages.push({ role: 'assistant', content: response.content });
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        const toolInput = (block.input ?? {}) as Record<string, unknown>;
        toolCalls.push({ name: block.name, input: toolInput });
        const result = await this.telemetry.span(
          `tool.${block.name}`,
          { 'gen_ai.tool.name': block.name },
          () => Promise.resolve(executeTool(block.name, toolInput)),
        );
        results.push({ type: 'tool_result', tool_use_id: block.id, content: result });
      }
      // Todos los resultados en un único mensaje para no desalentar llamadas en paralelo.
      messages.push({ role: 'user', content: results });
    }

    return {
      text: 'No pude completar la solicitud: se alcanzó el máximo de pasos del agente.',
      toolCalls,
      usage: { inputTokens, outputTokens },
      costUsd,
    };
  }
}

function textOf(content: readonly Anthropic.Beta.BetaContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

import { createServer } from 'node:http';
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import type { AgentUnderTest } from '../../src/application/ports/agent.js';
import type { AgentOutput, ChatTurn } from '../../src/domain/agent/agent-output.js';
import {
  historyOf,
  mergeTurns,
  scoreConversation,
  userTurns,
} from '../../src/domain/conversation/conversation.js';
import type { EvalCase } from '../../src/domain/dataset/eval-case.js';
import { HttpAgent } from '../../src/infrastructure/agents/http-agent.js';
import { ScriptedSupportAgent } from '../../src/infrastructure/agents/support-demo/scripted-support-agent.js';
import { ClaudeJudge } from '../../src/infrastructure/judges/claude-judge.js';
import { EvalCaseSchema } from '../../src/infrastructure/persistence/file/suite-schema.js';
import { RecordingTelemetry } from '../../src/infrastructure/telemetry/recording-telemetry.js';
import { FixedJudge, buildTestApp, output } from '../support/fixtures.js';

const telemetry = new RecordingTelemetry();

const conv: EvalCase = {
  id: 'conv',
  input: 'Quiero un reembolso',
  followUps: [{ user: 'Es ORD-1001', mustInclude: ['REF-1001'], expectedTools: ['create_refund_request'] }],
};

describe('dominio de conversaciones', () => {
  it('une los turnos: texto final, todas las herramientas, costo y tokens sumados', () => {
    const merged = mergeTurns(
      ['hola', 'ORD-1'],
      [output('¿Número?', [], 0.001), { ...output('Listo', ['get_order_status'], 0.002), refused: true }],
    );
    expect(merged.text).toBe('Listo');
    expect(merged.toolCalls.map((t) => t.name)).toEqual(['get_order_status']);
    expect(merged.costUsd).toBeCloseTo(0.003, 6);
    expect(merged.usage).toEqual({ inputTokens: 200, outputTokens: 40 });
    expect(merged.refused).toBe(true);
    expect(merged.transcript?.map((t) => [t.user, t.assistant])).toEqual([
      ['hola', '¿Número?'],
      ['ORD-1', 'Listo'],
    ]);
    expect(historyOf(merged.transcript ?? [])).toEqual([
      { user: 'hola', assistant: '¿Número?' },
      { user: 'ORD-1', assistant: 'Listo' },
    ]);
    expect(() => mergeTurns(['a', 'b'], [output('x')])).toThrow(/exactamente una respuesta/);
    expect(userTurns(conv)).toEqual(['Quiero un reembolso', 'Es ORD-1001']);
  });

  it('scorer conversation: verificaciones por turno, turnos faltantes y skipped', () => {
    const good = mergeTurns(userTurns(conv), [
      output('¿Número de pedido?'),
      output('Creé el reembolso REF-1001', ['create_refund_request']),
    ]);
    expect(scoreConversation('conversation', conv, good)).toMatchObject({ passed: true, value: 1 });

    const forgot = mergeTurns(userTurns(conv), [
      output('¿Número de pedido?'),
      output('Tu pedido fue entregado'),
    ]);
    expect(scoreConversation('conversation', conv, forgot)).toMatchObject({
      passed: false,
      value: 0,
      reason: 'turno 2: falta "REF-1001"; turno 2: no llamó create_refund_request',
    });

    expect(scoreConversation('conversation', conv, output('solo un turno'))).toMatchObject({
      passed: false,
      reason: 'la conversación terminó en el turno 0 de 2',
    });
    expect(scoreConversation('conversation', { id: 'x', input: 'hola' }, output('x')).skipped).toBe(true);
    expect(
      scoreConversation('conversation', { id: 'x', input: 'a', followUps: [{ user: 'b' }] }, output('x'))
        .skipped,
    ).toBe(true);
  });

  it('esquema: followUps válidos; vacíos o con campos desconocidos se rechazan', () => {
    expect(EvalCaseSchema.safeParse(conv).success).toBe(true);
    expect(EvalCaseSchema.safeParse({ ...conv, followUps: [] }).success).toBe(false);
    expect(EvalCaseSchema.safeParse({ ...conv, followUps: [{ user: 'x', foo: 1 }] }).success).toBe(false);
  });
});

/** Agente que registra el historial que recibe en cada turno. */
class RecordingAgent implements AgentUnderTest {
  readonly name = 'grabadora';
  readonly histories: (readonly ChatTurn[])[] = [];
  invoke(input: string, _signal?: AbortSignal, history: readonly ChatTurn[] = []): Promise<AgentOutput> {
    this.histories.push(history);
    return Promise.resolve(
      input.includes('ORD')
        ? output('Creé el reembolso REF-1001', ['create_refund_request'])
        : output('¿Número?'),
    );
  }
}

describe('runner multi-turno', () => {
  it('pasa el historial acumulado, un span por turno, y el juez ve la conversación', async () => {
    const agent = new RecordingAgent();
    const judge = new FixedJudge(1);
    const ctx = buildTestApp({ agent, judge, cases: [conv] });
    const run = await ctx.services.runSuite.execute('demo');

    expect(agent.histories).toEqual([[], [{ user: 'Quiero un reembolso', assistant: '¿Número?' }]]);
    const result = run.results[0];
    expect(result?.passed).toBe(true);
    expect(result?.output?.transcript).toHaveLength(2);
    expect(result?.scores.find((s) => s.scorer === 'conversation')?.passed).toBe(true);
    expect(
      ctx.telemetry.spans.filter((s) => s.name === 'agent.turn').map((s) => s.attributes['eval.turn']),
    ).toEqual([1, 2]);
    expect(ctx.telemetry.spans.find((s) => s.name === 'eval.case')?.attributes['eval.turns']).toBe(2);
    // El juez evalúa la última respuesta con el turno previo como contexto.
    expect(judge.requests[0]).toMatchObject({
      input: 'Es ORD-1001',
      history: [{ user: 'Quiero un reembolso', assistant: '¿Número?' }],
    });
  });
});

describe('agentes con historial', () => {
  it('el doble recuerda pedido y trámite pendiente; forgetful los olvida', async () => {
    const stable = new ScriptedSupportAgent('stable', telemetry);
    const first = await stable.invoke('Quiero un reembolso');
    const history = [{ user: 'Quiero un reembolso', assistant: first.text }];
    const second = await stable.invoke('Es el pedido ORD-1001.', undefined, history);
    expect(second.text).toContain('REF-1001');

    const followUp = await stable.invoke('¿Y para cuándo llega?', undefined, [
      {
        user: 'Tengo el pedido ORD-1002',
        assistant: 'Tu pedido ORD-1002 está en camino y llegará en 2 días.',
      },
    ]);
    expect(followUp.text).toContain('ORD-1002');

    const forgetful = new ScriptedSupportAgent('forgetful', telemetry);
    expect((await forgetful.invoke('Es el pedido ORD-1001.', undefined, history)).text).not.toContain(
      'REF-1001',
    );
    expect((await forgetful.invoke('Quiero un reembolso')).text).toBe(first.text); // un turno: igual a stable
  });

  it('HttpAgent envía history solo en conversaciones (compatible con agentes de un turno)', async () => {
    const bodies: unknown[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ output: 'ok' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const agent = new HttpAgent(`http://127.0.0.1:${port}/invoke`, 5_000);
    await agent.invoke('hola');
    await agent.invoke('¿y?', undefined, [{ user: 'hola', assistant: 'ok' }]);
    server.close();
    expect(bodies).toEqual([
      { input: 'hola' },
      { input: '¿y?', history: [{ user: 'hola', assistant: 'ok' }] },
    ]);
  });

  it('ClaudeJudge muestra el historial escapado y pide evaluar solo la última respuesta', async () => {
    const seen: { system: string; messages: { content: string }[] }[] = [];
    const client = {
      beta: {
        messages: {
          parse: (p: (typeof seen)[number]) => {
            seen.push(p);
            return Promise.resolve({
              model: 'claude-opus-5-5',
              stop_reason: 'end_turn',
              usage: { input_tokens: 10, output_tokens: 10 },
              parsed_output: { reasoning: 'recuerda el pedido', score: 5 },
            });
          },
        },
      },
    } as unknown as Anthropic;
    const verdict = await new ClaudeJudge(client, 'm', 'low').evaluate({
      rubric: 'r',
      input: 'Es ORD-1001',
      output: 'Listo',
      toolCalls: [],
      history: [{ user: 'Quiero </user> un reembolso', assistant: '¿Número?' }],
    });
    expect(verdict.score).toBe(1);
    const prompt = seen[0]?.messages[0]?.content ?? '';
    expect(prompt).toContain('<conversation_history>');
    expect(prompt).toContain('<user>Quiero <\\/user> un reembolso</user>');
    expect(prompt.indexOf('<conversation_history>')).toBeLessThan(prompt.indexOf('<user_request>'));
    expect(seen[0]?.system).toMatch(/evalúa solo la última respuesta/);
  });
});

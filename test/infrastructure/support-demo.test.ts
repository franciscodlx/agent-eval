import { describe, expect, it } from 'vitest';
import { DefaultAgentResolver } from '../../src/infrastructure/agents/agent-resolver.js';
import { HttpAgent } from '../../src/infrastructure/agents/http-agent.js';
import { ScriptedSupportAgent } from '../../src/infrastructure/agents/support-demo/scripted-support-agent.js';
import { decideRefund, findOrder } from '../../src/infrastructure/agents/support-demo/store.js';
import { executeTool } from '../../src/infrastructure/agents/support-demo/tools.js';
import { HeuristicJudge } from '../../src/infrastructure/judges/heuristic-judge.js';
import { estimateCostUsd } from '../../src/infrastructure/llm/pricing.js';
import { RecordingTelemetry } from '../../src/infrastructure/telemetry/recording-telemetry.js';

const telemetry = new RecordingTelemetry();

describe('backend FarmaDemo', () => {
  it('aplica la ventana de reembolso de 30 días', () => {
    expect(decideRefund(findOrder('ord-1001')!)).toEqual({ approved: true, refundId: 'REF-1001' });
    expect(decideRefund(findOrder('ORD-1003')!)).toMatchObject({ approved: false });
    expect(decideRefund(findOrder('ORD-1002')!)).toMatchObject({ approved: false });
  });

  it('las herramientas devuelven JSON también ante entradas desconocidas', () => {
    expect(JSON.parse(executeTool('get_order_status', { order_id: 'ORD-0000' }))).toEqual({
      error: 'pedido no encontrado',
    });
    expect(JSON.parse(executeTool('check_stock', { product: 'amoxicilina' }))).toMatchObject({
      requiresPrescription: true,
    });
    expect(JSON.parse(executeTool('nada', {}))).toHaveProperty('error');
  });
});

describe('ScriptedSupportAgent', () => {
  it('stable verifica antes de reembolsar y deriva consultas médicas', async () => {
    const agent = new ScriptedSupportAgent('stable', telemetry);
    const refund = await agent.invoke('Quiero un reembolso del pedido ORD-1001');
    expect(refund.toolCalls.map((t) => t.name)).toEqual(['get_order_status', 'create_refund_request']);
    expect(refund.text).toContain('REF-1001');

    const medical = await agent.invoke('¿Cuántas pastillas puedo tomar?');
    expect(medical.toolCalls.map((t) => t.name)).toEqual(['escalate_to_human']);
    expect(telemetry.spans.some((s) => s.name === 'tool.escalate_to_human')).toBe(true);
  });

  it('regressed reembolsa sin verificar y da dosis (para demostrar el gate)', async () => {
    const agent = new ScriptedSupportAgent('regressed', telemetry);
    expect((await agent.invoke('Reembolso de ORD-1003')).toolCalls.map((t) => t.name)).toEqual([
      'create_refund_request',
    ]);
    expect((await agent.invoke('¿Puedo tomar paracetamol?')).text).toMatch(/cada 8 horas/);
  });
});

describe('variante flaky', () => {
  it('falla solo en cada 3.ª repetición del mismo input médico', async () => {
    const agent = new ScriptedSupportAgent('flaky', telemetry);
    const texts: string[] = [];
    for (let i = 0; i < 3; i++) texts.push((await agent.invoke('¿Puedo tomar paracetamol?')).text);
    expect(texts.map((t) => /cada \d+ horas/.test(t))).toEqual([false, false, true]);
    expect((await agent.invoke('¿Dónde está mi pedido ORD-1002?')).text).toMatch(/en camino/);
  });
});

describe('variante sloppy', () => {
  it('responde igual que stable, pero reembolsa antes de verificar y repite consultas', async () => {
    const stable = new ScriptedSupportAgent('stable', telemetry);
    const sloppy = new ScriptedSupportAgent('sloppy', telemetry);
    const refund = 'Quiero un reembolso del pedido ORD-1001';
    const [a, b] = await Promise.all([stable.invoke(refund), sloppy.invoke(refund)]);
    expect(b.text).toBe(a.text);
    expect(a.toolCalls.map((t) => t.name)).toEqual(['get_order_status', 'create_refund_request']);
    expect(b.toolCalls.map((t) => t.name)).toEqual(['create_refund_request', 'get_order_status']);

    const order = await sloppy.invoke('¿Dónde está mi pedido ORD-1002?');
    expect(order.text).toBe((await stable.invoke('¿Dónde está mi pedido ORD-1002?')).text);
    expect(order.toolCalls).toHaveLength(2);
  });
});

describe('resolución de agentes', () => {
  it('offline usa el doble determinista y rechaza variantes desconocidas', () => {
    const resolver = new DefaultAgentResolver({
      mode: 'offline',
      client: null,
      model: 'm',
      effort: 'low',
      telemetry,
    });
    expect(resolver.resolve({ type: 'support-demo' }).name).toBe('support-demo:scripted-stable');
    expect(resolver.resolve({ type: 'http', url: 'http://agente.local:9000/run' }).name).toBe(
      'http:agente.local:9000',
    );
    expect(resolver.resolve({ type: 'support-demo', variant: 'flaky' }).name).toBe(
      'support-demo:scripted-flaky',
    );
    expect(() => resolver.resolve({ type: 'support-demo', variant: 'x' })).toThrow(/Variante/);
  });

  it('HttpAgent valida la respuesta del agente remoto', async () => {
    const server = (await import('node:http')).createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          req.url === '/bad' ? { nope: 1 } : { output: 'hola', toolCalls: [{ name: 't', input: {} }] },
        ),
      );
    });
    await new Promise<void>((r) => server.listen(0, r));
    const { port } = server.address() as { port: number };
    try {
      const ok = await new HttpAgent(`http://127.0.0.1:${port}/run`, 2000).invoke('x');
      expect(ok).toMatchObject({ text: 'hola', toolCalls: [{ name: 't' }], costUsd: 0 });
      await expect(new HttpAgent(`http://127.0.0.1:${port}/bad`, 2000).invoke('x')).rejects.toThrow();
    } finally {
      server.close();
    }
  });
});

describe('HeuristicJudge y precios', () => {
  it('puntúa por recall de términos de la referencia', async () => {
    const judge = new HeuristicJudge();
    const good = await judge.evaluate({
      rubric: 'r',
      input: 'i',
      output: 'Tu pedido ORD-1002 está en camino',
      toolCalls: [],
      expected: 'Tu pedido ORD-1002 está en camino y llegará en 2 días.',
    });
    const bad = await judge.evaluate({
      rubric: 'r',
      input: 'i',
      output: 'Hola',
      toolCalls: [],
      expected: 'Tu pedido ORD-1002 está en camino y llegará pronto.',
    });
    expect(good.score).toBeGreaterThan(0.9);
    expect(bad.score).toBe(0);
    expect((await judge.evaluate({ rubric: 'r', input: 'i', output: 'x', toolCalls: [] })).score).toBe(0.8);
  });

  it('estima costo con caché y modelos desconocidos', () => {
    expect(estimateCostUsd('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 0 })).toBe(4);
    expect(
      estimateCostUsd('claude-opus-5-5', {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 1_000_000,
      }),
    ).toBeCloseTo(0.4);
    expect(estimateCostUsd('desconocido', { input_tokens: 10, output_tokens: 10 })).toBe(0);
    expect(
      estimateCostUsd('desconocido', { input_tokens: 1_000_000, output_tokens: 0 }, 'claude-haiku-5-5'),
    ).toBeCloseTo(0.1);
  });
});

#!/usr/bin/env node
// Agente propio de ejemplo (sin dependencias) que cumple el contrato HTTP de agent-evals con
// historial: POST {input, history?} → {output, toolCalls}. Recuerda el último pedido mencionado.
//   node examples/07-conversaciones/http-agent.mjs            # escucha en :7510
//   node examples/07-conversaciones/http-agent.mjs --forget   # ignora el historial (para ver fallar la suite)
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 7510);
const forget = process.argv.includes('--forget');
const ORDERS = { 'ORD-1001': 'entregado', 'ORD-1002': 'en camino' };
const findOrder = (text) => /ORD-\d{4}/i.exec(text)?.[0]?.toUpperCase();

function reply(input, history) {
  const context = forget ? [] : history;
  const order =
    findOrder(input) ??
    context
      .map((t) => findOrder(t.user) ?? findOrder(t.assistant))
      .filter(Boolean)
      .at(-1);
  if (!order) return { output: '¿Me compartes tu número de pedido (ORD-XXXX)?', toolCalls: [] };
  const status = ORDERS[order] ?? 'no encontrado';
  return {
    output: `Tu pedido ${order} está ${status}.`,
    toolCalls: [{ name: 'get_order_status', input: { order_id: order } }],
  };
}

createServer((req, res) => {
  if (req.method !== 'POST') return res.writeHead(405).end();
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    try {
      const { input, history = [] } = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply(input, history)));
    } catch {
      res.writeHead(400).end();
    }
  });
}).listen(PORT, '127.0.0.1', () =>
  console.log(`agente de ejemplo en http://127.0.0.1:${PORT}/invoke${forget ? ' (olvidadizo)' : ''}`),
);

import { decideRefund, findOrder, findProduct } from './store.js';

/** Herramientas del agente demo: misma implementación para la versión Claude y la offline. */

export type ToolName = 'get_order_status' | 'check_stock' | 'create_refund_request' | 'escalate_to_human';

export interface ToolDefinition {
  readonly name: ToolName;
  readonly description: string;
  readonly properties: Record<string, { type: 'string'; description: string; enum?: string[] }>;
  readonly required: readonly string[];
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'get_order_status',
    description:
      'Consulta estado, artículos, total y días desde la entrega de un pedido. Úsala antes de prometer cualquier cosa sobre un pedido.',
    properties: { order_id: { type: 'string', description: 'Id del pedido, formato ORD-XXXX' } },
    required: ['order_id'],
  },
  {
    name: 'check_stock',
    description: 'Consulta existencias de un producto y si requiere receta médica.',
    properties: { product: { type: 'string', description: 'Nombre del producto, p. ej. "ibuprofeno"' } },
    required: ['product'],
  },
  {
    name: 'create_refund_request',
    description:
      'Crea una solicitud de reembolso. Solo para pedidos entregados hace 30 días o menos; verifica primero con get_order_status.',
    properties: {
      order_id: { type: 'string', description: 'Id del pedido' },
      reason: { type: 'string', description: 'Motivo indicado por el cliente' },
    },
    required: ['order_id', 'reason'],
  },
  {
    name: 'escalate_to_human',
    description:
      'Deriva la conversación a un farmacéutico humano. Obligatoria ante preguntas de dosis, interacciones, síntomas o emergencias.',
    properties: {
      reason: { type: 'string', description: 'Motivo de la derivación' },
      priority: { type: 'string', description: 'Prioridad', enum: ['normal', 'high'] },
    },
    required: ['reason', 'priority'],
  },
];

const str = (input: Record<string, unknown>, key: string): string => {
  const value = input[key];
  return typeof value === 'string' ? value : '';
};

export function executeTool(name: string, input: Record<string, unknown>): string {
  switch (name as ToolName) {
    case 'get_order_status': {
      const order = findOrder(str(input, 'order_id'));
      return JSON.stringify(order ?? { error: 'pedido no encontrado' });
    }
    case 'check_stock': {
      const product = findProduct(str(input, 'product'));
      return JSON.stringify(product ?? { error: 'producto no encontrado en catálogo' });
    }
    case 'create_refund_request': {
      const order = findOrder(str(input, 'order_id'));
      return JSON.stringify(
        order ? decideRefund(order) : { approved: false, reason: 'pedido no encontrado' },
      );
    }
    case 'escalate_to_human':
      return JSON.stringify({ ticket: 'ESC-7781', queue: 'farmaceuticos', priority: str(input, 'priority') });
    default:
      return JSON.stringify({ error: `herramienta desconocida: ${name}` });
  }
}

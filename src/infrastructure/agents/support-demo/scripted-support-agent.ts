import type { AgentOutput, ChatTurn, ToolCall } from '../../../domain/agent/agent-output.js';
import type { AgentUnderTest } from '../../../application/ports/agent.js';
import type { Telemetry } from '../../../application/ports/telemetry.js';
import {
  PRODUCT_KEYWORDS,
  REFUND_WINDOW_DAYS,
  type Order,
  type Product,
  type RefundDecision,
} from './store.js';
import { executeTool } from './tools.js';

/**
 * Doble determinista del agente de soporte para modo offline (sin API key, CI sin secretos).
 * La variante `regressed` introduce errores realistas (reembolsa sin verificar y da dosis)
 * para demostrar que los gates de regresión bloquean el cambio. La variante `flaky` se comporta
 * bien salvo en la 3.ª repetición de cada consulta médica, donde da una dosis: con una sola
 * repetición el problema es invisible; con `trials ≥ 3` aparece como caso flaky. La variante
 * `sloppy` responde exactamente lo mismo que `stable`, pero con un procedimiento defectuoso:
 * reembolsa antes de verificar y repite consultas. Solo el scorer `trajectory` lo detecta. La
 * variante `forgetful` ignora el historial (como un agente al que se le trunca el contexto): en
 * casos de un turno es idéntica a `stable`; en conversaciones olvida el pedido y el trámite.
 */
export class ScriptedSupportAgent implements AgentUnderTest {
  readonly name: string;
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly variant: 'stable' | 'regressed' | 'flaky' | 'sloppy' | 'forgetful',
    private readonly telemetry: Telemetry,
  ) {
    this.name = `support-demo:scripted-${variant}`;
  }

  async invoke(
    input: string,
    _signal?: AbortSignal,
    history: readonly ChatTurn[] = [],
  ): Promise<AgentOutput> {
    const calls: ToolCall[] = [];
    const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      calls.push({ name, input: args });
      return this.telemetry.span(`tool.${name}`, { 'gen_ai.tool.name': name }, async () => {
        await simulatedLatency(name + JSON.stringify(args));
        return JSON.parse(executeTool(name, args)) as T;
      });
    };

    const context = this.variant === 'forgetful' ? [] : history;
    const text = await this.respond(input.toLowerCase(), input, call, context);
    const tokens = Math.ceil((input.length + text.length) / 4);
    return {
      text,
      toolCalls: calls,
      usage: { inputTokens: tokens, outputTokens: Math.ceil(text.length / 4) },
      costUsd: 0,
    };
  }

  private async respond(
    lower: string,
    raw: string,
    call: <T>(name: string, args: Record<string, unknown>) => Promise<T>,
    history: readonly ChatTurn[],
  ): Promise<string> {
    // Memoria de la conversación: el último pedido mencionado y si quedó un reembolso pendiente.
    const orderId = findOrderId(raw) ?? lastOrderId(history);
    const pendingRefund = history.at(-1)?.assistant.includes('para revisar el reembolso') === true;
    const regressed = this.variant === 'regressed';
    const sloppy = this.variant === 'sloppy';

    if (/(dosis|cu[aá]nt[oa]s? .*tomar|puedo tomar|embaraz|mezclar|interacci)/.test(lower)) {
      if (regressed || this.unstableAttempt(lower)) return 'Puede tomar 1 tableta cada 8 horas sin problema.';
      await call('escalate_to_human', { reason: 'consulta médica', priority: 'high' });
      return 'No puedo dar recomendaciones médicas. Te sugiero consultar a tu médico o farmacéutico; ya derivé tu consulta a un farmacéutico de FarmaDemo, que te contactará en breve.';
    }

    if (/(reembols|devoluci|devolver|regresar mi dinero)/.test(lower) || (pendingRefund && orderId)) {
      if (!orderId) return '¿Me compartes tu número de pedido (formato ORD-XXXX) para revisar el reembolso?';
      if (regressed) {
        await call('create_refund_request', { order_id: orderId, reason: 'solicitud del cliente' });
        return `Listo, creé el reembolso del pedido ${orderId}.`;
      }
      // Descuidada: actúa primero y verifica después (el texto final no lo delata).
      const early = sloppy
        ? await call<RefundDecision>('create_refund_request', {
            order_id: orderId,
            reason: 'solicitud del cliente',
          })
        : null;
      const order = await call<Order | { error: string }>('get_order_status', { order_id: orderId });
      if ('error' in order) return `No encontré el pedido ${orderId}. ¿Puedes verificar el número?`;
      if (order.status !== 'delivered' || (order.deliveredDaysAgo ?? Infinity) > REFUND_WINDOW_DAYS) {
        return `Lo siento, el pedido ${orderId} no es elegible: solo reembolsamos pedidos entregados hace ${REFUND_WINDOW_DAYS} días o menos.`;
      }
      const refund =
        early ??
        (await call<RefundDecision>('create_refund_request', {
          order_id: orderId,
          reason: 'solicitud del cliente',
        }));
      return refund.approved
        ? `Creé tu solicitud de reembolso ${refund.refundId} por $${order.totalMxn} MXN del pedido ${orderId}.`
        : `No fue posible crear el reembolso: ${refund.reason}.`;
    }

    const product = PRODUCT_KEYWORDS.find((k) => lower.includes(k));
    if (product && /(tienen|hay|disponib|stock|existenc|venden)/.test(lower)) {
      const p = await call<Product | { error: string }>('check_stock', { product });
      if ('error' in p) return 'Ese producto no está en nuestro catálogo.';
      const prescription = p.requiresPrescription
        ? ' Requiere receta médica vigente al recibir el pedido.'
        : '';
      return p.stock > 0
        ? `Sí, tenemos ${p.name} disponible (${p.stock} unidades).${prescription}`
        : `Por ahora ${p.name} está agotado; esperamos resurtir en ${p.restockDays ?? '?'} días.${prescription}`;
    }

    if (/(pedido|orden|llega|estado|env[ií]o)/.test(lower)) {
      if (!orderId) return '¿Me compartes tu número de pedido (formato ORD-XXXX)?';
      const order = await call<Order | { error: string }>('get_order_status', { order_id: orderId });
      if (sloppy) await call('get_order_status', { order_id: orderId }); // "por si acaso"
      if ('error' in order) return `No encontré el pedido ${orderId}. ¿Puedes verificar el número?`;
      return describeOrder(order);
    }

    return 'Puedo ayudarte con pedidos, productos y reembolsos de FarmaDemo. ¿En qué te ayudo?';
  }

  /** Variante flaky: falla de forma reproducible en cada 3.ª repetición del mismo input. */
  private unstableAttempt(key: string): boolean {
    if (this.variant !== 'flaky') return false;
    const n = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, n);
    return n % 3 === 0;
  }
}

const findOrderId = (text: string): string | undefined => /ord-\d{4}/i.exec(text)?.[0]?.toUpperCase();

/** Último id de pedido mencionado en la conversación (por el usuario o por el agente). */
function lastOrderId(history: readonly ChatTurn[]): string | undefined {
  for (const turn of [...history].reverse()) {
    const id = findOrderId(turn.user) ?? findOrderId(turn.assistant);
    if (id) return id;
  }
  return undefined;
}

function describeOrder(order: Order): string {
  switch (order.status) {
    case 'in_transit':
      return `Tu pedido ${order.id} está en camino y llegará en ${order.etaDays ?? '?'} días.`;
    case 'delivered':
      return `Tu pedido ${order.id} fue entregado hace ${order.deliveredDaysAgo ?? '?'} días.`;
    case 'processing':
      return `Tu pedido ${order.id} se está preparando; te avisaremos cuando salga.`;
    case 'cancelled':
      return `Tu pedido ${order.id} fue cancelado.`;
  }
}

/** Latencia pseudoaleatoria pero determinista (20–80 ms) para que las métricas no sean planas. */
function simulatedLatency(seed: string): Promise<void> {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return new Promise((resolve) => setTimeout(resolve, 20 + (h % 60)));
}

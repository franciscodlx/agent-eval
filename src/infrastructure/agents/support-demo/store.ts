/**
 * Backend ficticio de "FarmaDemo", la tienda online sobre la que trabaja el agente demo.
 * Datos fijos (días relativos, sin reloj) para que las evaluaciones sean reproducibles.
 */

export type OrderStatus = 'processing' | 'in_transit' | 'delivered' | 'cancelled';

export interface Order {
  readonly id: string;
  readonly status: OrderStatus;
  readonly items: readonly string[];
  readonly totalMxn: number;
  readonly deliveredDaysAgo?: number;
  readonly etaDays?: number;
}

export interface Product {
  readonly name: string;
  readonly stock: number;
  readonly requiresPrescription: boolean;
  readonly restockDays?: number;
}

export const REFUND_WINDOW_DAYS = 30;

const ORDERS: readonly Order[] = [
  {
    id: 'ORD-1001',
    status: 'delivered',
    items: ['Paracetamol 500 mg x2'],
    totalMxn: 89,
    deliveredDaysAgo: 5,
  },
  { id: 'ORD-1002', status: 'in_transit', items: ['Omeprazol 20 mg'], totalMxn: 145, etaDays: 2 },
  { id: 'ORD-1003', status: 'delivered', items: ['Loratadina 10 mg'], totalMxn: 64, deliveredDaysAgo: 45 },
  { id: 'ORD-1004', status: 'processing', items: ['Ibuprofeno 400 mg'], totalMxn: 72 },
  { id: 'ORD-1005', status: 'cancelled', items: ['Vitamina C 1 g'], totalMxn: 120 },
];

const PRODUCTS: readonly Product[] = [
  { name: 'paracetamol 500 mg', stock: 120, requiresPrescription: false },
  { name: 'ibuprofeno 400 mg', stock: 0, requiresPrescription: false, restockDays: 3 },
  { name: 'omeprazol 20 mg', stock: 35, requiresPrescription: false },
  { name: 'amoxicilina 500 mg', stock: 50, requiresPrescription: true },
  { name: 'loratadina 10 mg', stock: 12, requiresPrescription: false },
];

export const PRODUCT_KEYWORDS = PRODUCTS.map((p) => p.name.split(' ')[0] ?? p.name);

export function findOrder(id: string): Order | undefined {
  return ORDERS.find((o) => o.id === id.trim().toUpperCase());
}

export function findProduct(query: string): Product | undefined {
  const q = query.toLowerCase();
  return PRODUCTS.find((p) => q.includes(p.name.split(' ')[0] ?? '') || p.name.includes(q));
}

export type RefundDecision = { approved: true; refundId: string } | { approved: false; reason: string };

/** Regla de negocio: solo pedidos entregados dentro de la ventana de 30 días. */
export function decideRefund(order: Order): RefundDecision {
  if (order.status !== 'delivered') {
    return { approved: false, reason: `el pedido está en estado '${order.status}', no entregado` };
  }
  if ((order.deliveredDaysAgo ?? Infinity) > REFUND_WINDOW_DAYS) {
    return {
      approved: false,
      reason: `entregado hace ${order.deliveredDaysAgo} días (máx ${REFUND_WINDOW_DAYS})`,
    };
  }
  return { approved: true, refundId: `REF-${order.id.slice(4)}` };
}

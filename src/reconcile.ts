import { Pool } from 'pg';
import { GatewayPayment, PaymentGateway, WebhookEvent } from './gateway';

const PAID_GATEWAY = new Set(['captured', 'refunded']);
const PAID_OURS = new Set(['captured', 'partially_refunded', 'refunded']);

export type Mismatch = {
  kind: 'missing_capture' | 'status_mismatch' | 'amount_mismatch' | 'unknown_order' | 'missing_at_gateway';
  paymentId?: string;
  gatewayOrderId?: string;
  gatewayPaymentId?: string;
  details: Record<string, unknown>;
  repaired: boolean;
};

export type ReconcileResult = { runId: string; checked: number; mismatches: Mismatch[] };

/**
 * Compares the gateway (source of truth for money) with PayGuard's records.
 * Webhooks are best-effort; reconciliation is the safety net that catches what they missed.
 *
 * Repair: a capture the gateway has but we never applied (lost webhook) is fixed by
 * inserting a synthetic event into the SAME inbox the webhooks use. The worker then
 * applies it through the normal path (state machine, ledger, merchant notification).
 * Its event id is deterministic, so running reconciliation twice never repairs twice.
 * Everything else is only reported: money mismatches need a human.
 */
export async function reconcile(
  pool: Pool,
  gateway: PaymentGateway,
  window: { from: Date; to: Date },
  opts: { repair?: boolean } = {},
): Promise<ReconcileResult> {
  const repair = opts.repair ?? true;
  const gatewayPayments = await gateway.listPayments(window.from, window.to);

  const run = await pool.query<{ id: string }>(
    `INSERT INTO reconciliation_runs (gateway, window_from, window_to) VALUES ($1, $2, $3) RETURNING id`,
    [gateway.name, window.from, window.to],
  );
  const runId = run.rows[0].id;
  const mismatches: Mismatch[] = [];

  // Gateway -> ours
  const seenOrders = new Set<string>();
  for (const g of gatewayPayments) {
    seenOrders.add(g.orderId);
    const { rows } = await pool.query('SELECT * FROM payments WHERE gateway = $1 AND gateway_order_id = $2', [gateway.name, g.orderId]);
    const ours = rows[0];
    if (!ours) {
      mismatches.push({ kind: 'unknown_order', gatewayOrderId: g.orderId, gatewayPaymentId: g.paymentId, details: { gateway: g }, repaired: false });
      continue;
    }
    const base = { paymentId: String(ours.id), gatewayOrderId: g.orderId, gatewayPaymentId: g.paymentId };
    if (Number(ours.amount) !== g.amount) {
      mismatches.push({ kind: 'amount_mismatch', ...base, details: { ours: Number(ours.amount), gateway: g.amount }, repaired: false });
      continue;
    }
    const gatewayPaid = PAID_GATEWAY.has(g.status);
    const oursPaid = PAID_OURS.has(ours.status);
    if (gatewayPaid && !oursPaid) {
      const repaired = repair && g.status === 'captured' ? await enqueueSyntheticCapture(pool, gateway.name, g) : false;
      mismatches.push({ kind: 'missing_capture', ...base, details: { ours: ours.status, gateway: g.status }, repaired });
    } else if (!gatewayPaid && oursPaid) {
      mismatches.push({ kind: 'status_mismatch', ...base, details: { ours: ours.status, gateway: g.status }, repaired: false });
    }
  }

  // Ours -> gateway: we think it's paid, but the gateway doesn't list it at all
  const oursPaid = await pool.query(
    `SELECT * FROM payments
      WHERE gateway = $1 AND status IN ('captured','partially_refunded','refunded')
        AND created_at BETWEEN $2 AND $3`,
    [gateway.name, window.from, window.to],
  );
  for (const p of oursPaid.rows) {
    if (!seenOrders.has(p.gateway_order_id)) {
      mismatches.push({
        kind: 'missing_at_gateway',
        paymentId: String(p.id),
        gatewayOrderId: p.gateway_order_id,
        gatewayPaymentId: p.gateway_payment_id ?? undefined,
        details: { ours: p.status },
        repaired: false,
      });
    }
  }

  for (const m of mismatches) {
    await pool.query(
      `INSERT INTO reconciliation_mismatches (run_id, kind, payment_id, gateway_order_id, gateway_payment_id, details, repaired)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [runId, m.kind, m.paymentId ?? null, m.gatewayOrderId ?? null, m.gatewayPaymentId ?? null, JSON.stringify(m.details), m.repaired],
    );
  }
  await pool.query(
    `UPDATE reconciliation_runs SET checked = $2, mismatches = $3, repaired = $4, finished_at = now() WHERE id = $1`,
    [runId, gatewayPayments.length, mismatches.length, mismatches.filter((m) => m.repaired).length],
  );
  return { runId, checked: gatewayPayments.length, mismatches };
}

async function enqueueSyntheticCapture(pool: Pool, gateway: string, g: GatewayPayment): Promise<boolean> {
  const event: WebhookEvent = {
    eventId: `recon:${g.paymentId}:captured`,
    type: 'payment.captured',
    rawType: 'payment.captured',
    orderId: g.orderId,
    paymentId: g.paymentId,
    amount: g.amount,
  };
  const r = await pool.query(
    `INSERT INTO inbox_events (gateway, gateway_event_id, event_type, data, payload)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (gateway, gateway_event_id) DO NOTHING RETURNING id`,
    [gateway, event.eventId, event.rawType, JSON.stringify(event), JSON.stringify({ source: 'reconciliation', gateway_payment: g })],
  );
  return r.rowCount === 1;
}

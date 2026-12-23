import { PoolClient } from 'pg';

/**
 * Queue a merchant notification. Must be called with the SAME client/transaction
 * that changes the payment or refund: if that transaction rolls back, the
 * notification disappears with it; if it commits, delivery is guaranteed (at least once).
 */
export async function enqueueMerchantEvent(
  client: PoolClient,
  merchantId: string,
  eventType: string,
  data: Record<string, unknown>,
): Promise<void> {
  await client.query('INSERT INTO outbox (merchant_id, event_type, data) VALUES ($1, $2, $3)', [
    merchantId,
    eventType,
    JSON.stringify(data),
  ]);
}

export const paymentData = (p: any) => ({
  payment_id: String(p.id),
  merchant_order_ref: p.merchant_order_ref,
  amount: Number(p.amount),
  currency: p.currency,
  status: p.status,
  gateway: p.gateway,
  gateway_order_id: p.gateway_order_id,
  gateway_payment_id: p.gateway_payment_id,
});

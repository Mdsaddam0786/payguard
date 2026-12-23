import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';

type Entry = { account: string; debit?: number; credit?: number };

export const accounts = {
  /** Money the gateway has collected and owes to the platform. */
  gatewayReceivable: (gateway: string) => `gateway:${gateway}:receivable`,
  /** Money the platform owes the merchant. */
  merchantPayable: (merchantId: string) => `merchant:${merchantId}:payable`,
};

/**
 * Writes one balanced group of entries. The DB trigger re-checks the balance
 * at COMMIT, so a bug here can never leave an unbalanced ledger.
 */
export async function postTransaction(
  client: PoolClient,
  opts: { paymentId: string; refundId?: string; sourceEventId?: string; description: string; entries: Entry[] },
): Promise<string> {
  const txnId = randomUUID();
  const values: unknown[] = [];
  const rows = opts.entries.map((e, i) => {
    values.push(txnId, opts.paymentId, opts.refundId ?? null, opts.sourceEventId ?? null, e.account, e.debit ?? 0, e.credit ?? 0, opts.description);
    const b = i * 8;
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8})`;
  });
  await client.query(
    `INSERT INTO ledger_entries (txn_id, payment_id, refund_id, source_event_id, account, debit, credit, description)
     VALUES ${rows.join(', ')}`,
    values,
  );
  return txnId;
}

export function postCapture(
  client: PoolClient,
  p: { id: string; merchant_id: string; gateway: string; amount: number },
  sourceEventId: string,
) {
  return postTransaction(client, {
    paymentId: p.id,
    sourceEventId,
    description: 'payment captured',
    entries: [
      { account: accounts.gatewayReceivable(p.gateway), debit: p.amount },
      { account: accounts.merchantPayable(p.merchant_id), credit: p.amount },
    ],
  });
}

export function postRefund(
  client: PoolClient,
  p: { id: string; merchant_id: string; gateway: string },
  refund: { id: string; amount: number },
  sourceEventId: string,
) {
  return postTransaction(client, {
    paymentId: p.id,
    refundId: refund.id,
    sourceEventId,
    description: 'refund processed',
    entries: [
      { account: accounts.merchantPayable(p.merchant_id), debit: refund.amount },
      { account: accounts.gatewayReceivable(p.gateway), credit: refund.amount },
    ],
  });
}

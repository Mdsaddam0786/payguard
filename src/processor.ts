import { Pool, PoolClient } from 'pg';
import { WebhookEvent } from './gateway';
import { postCapture, postRefund } from './ledger';
import { enqueueMerchantEvent, paymentData } from './outbox';
import { decide, PaymentStatus } from './state-machine';

/** Transient problem (e.g. the webhook arrived before our own write): retry later with backoff. */
export class RetryableError extends Error {}

type Outcome = { status: 'processed' | 'ignored' | 'failed'; note?: string };

type InboxRow = {
  id: string;
  gateway: string;
  data: WebhookEvent;
  attempts: number;
};

export const MAX_ATTEMPTS = 10;
/** 2s, 4s, 8s ... capped at 5 min, plus jitter so retries from many events don't line up. */
export const backoffSeconds = (attempt: number) => Math.min(2 ** attempt, 300) + Math.random();

const TARGET: Record<string, PaymentStatus> = {
  'payment.authorized': 'authorized',
  'payment.captured': 'captured',
  'payment.failed': 'failed',
};

async function handlePaymentEvent(client: PoolClient, ev: InboxRow): Promise<Outcome> {
  const e = ev.data;
  // Row lock: events for the same payment are applied one at a time, in any order they arrive.
  const { rows } = await client.query(
    'SELECT * FROM payments WHERE gateway = $1 AND gateway_order_id = $2 FOR UPDATE',
    [ev.gateway, e.orderId],
  );
  const p = rows[0];
  if (!p) throw new RetryableError(`no payment for order ${e.orderId} yet`);

  const target = TARGET[e.type];
  if (target !== 'failed' && e.amount !== Number(p.amount)) {
    return { status: 'failed', note: `amount mismatch: gateway ${e.amount}, expected ${p.amount}` };
  }

  const decision = decide(p.status, target);
  if (decision !== 'apply') return { status: 'ignored', note: `${p.status} -> ${target}: ${decision}` };

  const updated = await client.query(
    `UPDATE payments SET status = $2, gateway_payment_id = COALESCE($3, gateway_payment_id), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [p.id, target, e.paymentId ?? null],
  );
  if (target === 'captured') {
    await postCapture(client, { id: p.id, merchant_id: p.merchant_id, gateway: p.gateway, amount: Number(p.amount) }, ev.id);
  }
  // Same transaction: the merchant is told if and only if the change commits.
  await enqueueMerchantEvent(client, p.merchant_id, `payment.${target}`, paymentData(updated.rows[0]));
  return { status: 'processed', note: `${p.status} -> ${target}` };
}

async function handleRefundEvent(client: PoolClient, ev: InboxRow): Promise<Outcome> {
  const e = ev.data;
  const { rows } = await client.query('SELECT * FROM refunds WHERE gateway_refund_id = $1', [e.refundId]);
  const refund = rows[0];
  // The refund API saves gateway_refund_id right after the gateway call; the webhook can win that race.
  if (!refund) throw new RetryableError(`no refund ${e.refundId} yet`);

  // Lock order everywhere: payment first, then refund. Same order = no deadlocks.
  const pay = (await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [refund.payment_id])).rows[0];
  const r = (await client.query('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refund.id])).rows[0];

  if (e.type === 'refund.failed') {
    if (r.status === 'processed' || r.status === 'failed') return { status: 'ignored', note: `refund already ${r.status}` };
    await client.query(`UPDATE refunds SET status = 'failed', updated_at = now() WHERE id = $1`, [r.id]);
    await enqueueMerchantEvent(client, pay.merchant_id, 'refund.failed', {
      refund_id: String(r.id),
      amount: Number(r.amount),
      gateway_refund_id: r.gateway_refund_id,
      payment: paymentData(pay),
    });
    return { status: 'processed', note: 'refund failed, amount released' };
  }

  if (r.status === 'processed') return { status: 'ignored', note: 'refund already processed' };
  if (r.status === 'failed') return { status: 'failed', note: 'gateway processed a refund we marked failed: needs review' };
  if (pay.status !== 'captured' && pay.status !== 'partially_refunded') {
    throw new RetryableError(`payment ${pay.id} is ${pay.status}, waiting for capture event`);
  }

  await client.query(`UPDATE refunds SET status = 'processed', updated_at = now() WHERE id = $1`, [r.id]);
  const done = await client.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE payment_id = $1 AND status = 'processed'`,
    [pay.id],
  );
  const newStatus = Number(done.rows[0].total) >= Number(pay.amount) ? 'refunded' : 'partially_refunded';
  const updatedPay = await client.query('UPDATE payments SET status = $2, updated_at = now() WHERE id = $1 RETURNING *', [
    pay.id,
    newStatus,
  ]);
  await postRefund(client, { id: pay.id, merchant_id: pay.merchant_id, gateway: pay.gateway }, { id: r.id, amount: Number(r.amount) }, ev.id);
  await enqueueMerchantEvent(client, pay.merchant_id, 'refund.processed', {
    refund_id: String(r.id),
    amount: Number(r.amount),
    gateway_refund_id: r.gateway_refund_id,
    payment: paymentData(updatedPay.rows[0]),
  });
  return { status: 'processed', note: `${pay.status} -> ${newStatus}` };
}

export async function handleEvent(client: PoolClient, ev: InboxRow): Promise<Outcome> {
  const type = ev.data.type;
  if (type.startsWith('payment.')) return handlePaymentEvent(client, ev);
  if (type.startsWith('refund.')) return handleRefundEvent(client, ev);
  return { status: 'ignored', note: `unsupported event ${ev.data.rawType}` };
}

/**
 * Claims ONE due event and processes it in a single transaction.
 * SKIP LOCKED lets many workers run in parallel without picking the same event.
 * If processing throws, a SAVEPOINT rollback undoes its partial writes and the
 * event is rescheduled with backoff. If the worker process dies mid-way, the
 * whole transaction rolls back and the event is simply picked up again.
 */
export async function processNextEvent(pool: Pool, log: (msg: string) => void = () => {}): Promise<'processed' | 'empty'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<InboxRow>(
      `SELECT id, gateway, data, attempts FROM inbox_events
        WHERE status = 'pending' AND next_attempt_at <= now()
        ORDER BY id
        FOR UPDATE SKIP LOCKED
        LIMIT 1`,
    );
    const ev = rows[0];
    if (!ev) {
      await client.query('COMMIT');
      return 'empty';
    }

    await client.query('SAVEPOINT work');
    try {
      const out = await handleEvent(client, ev);
      await client.query(
        `UPDATE inbox_events SET status = $2, attempts = attempts + 1, last_error = $3, processed_at = now() WHERE id = $1`,
        [ev.id, out.status, out.status === 'processed' ? null : out.note ?? null],
      );
      log(`event ${ev.id} ${ev.data.type}: ${out.status}${out.note ? ` (${out.note})` : ''}`);
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT work');
      const attempts = ev.attempts + 1;
      const dead = attempts >= MAX_ATTEMPTS;
      const msg = (err as Error).message;
      await client.query(
        `UPDATE inbox_events
            SET attempts = $2, last_error = $3, status = $4,
                next_attempt_at = now() + make_interval(secs => $5)
          WHERE id = $1`,
        [ev.id, attempts, msg, dead ? 'failed' : 'pending', backoffSeconds(attempts)],
      );
      log(`event ${ev.id} ${ev.data.type}: ${dead ? 'FAILED for good' : `retry #${attempts}`} (${msg})`);
    }
    await client.query('COMMIT');
    return 'processed';
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

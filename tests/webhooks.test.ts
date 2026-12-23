import { Pool } from 'pg';
import { canonicalJson, sha256 } from '../src/crypto';
import {
  createMerchant,
  drain,
  makeRetriesDue,
  paymentEvent,
  refundEvent,
  resetDb,
  setupTestDb,
  signedWebhook,
  testApp,
} from './helpers';

let pool: Pool;

beforeAll(async () => {
  pool = await setupTestDb();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

const AMOUNT = 49900;

async function setup() {
  const { app, gateway } = testApp(pool);
  const m = await createMerchant(pool);
  const auth = { authorization: `Bearer ${m.apiKey}` };
  const res = await app.inject({
    method: 'POST',
    url: '/v1/payments',
    headers: { ...auth, 'idempotency-key': `pay-${Math.random()}` },
    payload: { amount: AMOUNT, currency: 'INR', merchant_order_ref: 'order_1' },
  });
  const payment = res.json();
  return { app, gateway, auth, merchant: m, payment, orderId: payment.gateway_order_id as string };
}

const status = async (id: string) => (await pool.query('SELECT status FROM payments WHERE id = $1', [id])).rows[0].status;
const count = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0].n as number;

async function capture(app: Awaited<ReturnType<typeof setup>>['app'], orderId: string, paymentId = 'pay_A') {
  await app.inject(signedWebhook(paymentEvent('payment.authorized', { orderId, paymentId, amount: AMOUNT })));
  await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId, paymentId, amount: AMOUNT })));
  await drain(pool);
}

describe('webhook intake', () => {
  test('rejects a bad signature and stores nothing', async () => {
    const { app, orderId } = await setup();
    const req = signedWebhook(paymentEvent('payment.captured', { orderId, paymentId: 'pay_A', amount: AMOUNT }), 'evt_1', 'wrong_secret');
    const res = await app.inject(req);
    expect(res.statusCode).toBe(401);
    expect(await count('SELECT count(*)::int AS n FROM inbox_events')).toBe(0);
  });

  test('the same event delivered 50 times concurrently is stored once and applied once', async () => {
    const { app, payment, orderId } = await setup();
    const req = signedWebhook(paymentEvent('payment.captured', { orderId, paymentId: 'pay_A', amount: AMOUNT }), 'evt_dup');

    const responses = await Promise.all(Array.from({ length: 50 }, () => app.inject(req)));
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    expect(responses.filter((r) => r.json().duplicate === false)).toHaveLength(1);
    expect(await count('SELECT count(*)::int AS n FROM inbox_events')).toBe(1);

    await drain(pool);
    expect(await status(payment.id)).toBe('captured');
    expect(await count('SELECT count(*)::int AS n FROM ledger_entries')).toBe(2); // one debit + one credit
  });
});

describe('state machine', () => {
  test('captured arriving before authorized still ends captured; the late event is ignored', async () => {
    const { app, payment, orderId } = await setup();
    await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId, paymentId: 'pay_A', amount: AMOUNT }), 'evt_cap'));
    await app.inject(signedWebhook(paymentEvent('payment.authorized', { orderId, paymentId: 'pay_A', amount: AMOUNT }), 'evt_auth'));
    await drain(pool);

    expect(await status(payment.id)).toBe('captured');
    const ev = (await pool.query(`SELECT status FROM inbox_events WHERE gateway_event_id = 'evt_auth'`)).rows[0];
    expect(ev.status).toBe('ignored');
  });

  test('a failed event after capture does not undo the capture', async () => {
    const { app, payment, orderId } = await setup();
    await capture(app, orderId);
    await app.inject(signedWebhook(paymentEvent('payment.failed', { orderId, paymentId: 'pay_A', amount: AMOUNT })));
    await drain(pool);
    expect(await status(payment.id)).toBe('captured');
  });

  test('an amount mismatch is flagged and not applied', async () => {
    const { app, payment, orderId } = await setup();
    await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId, paymentId: 'pay_A', amount: 1 }), 'evt_bad'));
    await drain(pool);
    expect(await status(payment.id)).toBe('created');
    const ev = (await pool.query(`SELECT status, last_error FROM inbox_events WHERE gateway_event_id = 'evt_bad'`)).rows[0];
    expect(ev.status).toBe('failed');
    expect(ev.last_error).toMatch(/amount mismatch/);
  });

  test('an event for an order we have not saved yet is retried with backoff, then applied', async () => {
    const { app, merchant } = await setup();
    await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId: 'order_late', paymentId: 'pay_L', amount: AMOUNT }), 'evt_late'));
    await drain(pool);

    let ev = (await pool.query(`SELECT status, attempts, next_attempt_at > now() AS later FROM inbox_events`)).rows[0];
    expect(ev).toMatchObject({ status: 'pending', attempts: 1, later: true });

    // Our own write lands, then the retry succeeds
    const p = await pool.query(
      `INSERT INTO payments (merchant_id, merchant_order_ref, amount, gateway, gateway_order_id)
       VALUES ($1, 'late', $2, 'mock', 'order_late') RETURNING id`,
      [merchant.id, AMOUNT],
    );
    await makeRetriesDue(pool);
    await drain(pool);
    expect(await status(p.rows[0].id)).toBe('captured');
    ev = (await pool.query(`SELECT status, attempts FROM inbox_events`)).rows[0];
    expect(ev).toMatchObject({ status: 'processed', attempts: 2 });
  });

  test('4 workers in parallel process 10 payments exactly once each', async () => {
    const { app, merchant } = await setup();
    const orders: string[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/payments',
        headers: { authorization: `Bearer ${merchant.apiKey}`, 'idempotency-key': `bulk-${i}` },
        payload: { amount: AMOUNT, currency: 'INR', merchant_order_ref: `bulk_${i}` },
      });
      orders.push(res.json().gateway_order_id);
    }
    for (const [i, orderId] of orders.entries()) {
      await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId, paymentId: `pay_${i}`, amount: AMOUNT })));
    }

    await Promise.all([drain(pool), drain(pool), drain(pool), drain(pool)]);

    expect(await count(`SELECT count(*)::int AS n FROM inbox_events WHERE status = 'processed' AND attempts = 1`)).toBe(10);
    expect(await count(`SELECT count(*)::int AS n FROM ledger_entries`)).toBe(20);
  });
});

describe('ledger', () => {
  test('debits always equal credits', async () => {
    const { app, orderId } = await setup();
    await capture(app, orderId);
    const sums = (await pool.query('SELECT SUM(debit)::bigint AS d, SUM(credit)::bigint AS c FROM ledger_entries')).rows[0];
    expect(Number(sums.d)).toBe(AMOUNT);
    expect(sums.d).toBe(sums.c);
  });

  test('the database rejects an unbalanced transaction at commit', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ledger_entries (txn_id, account, debit) VALUES ('00000000-0000-0000-0000-000000000001', 'x', 100)`,
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced ledger transaction/);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  test('ledger rows cannot be edited or deleted', async () => {
    const { app, orderId } = await setup();
    await capture(app, orderId);
    await expect(pool.query('UPDATE ledger_entries SET debit = debit + 1 WHERE debit > 0')).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM ledger_entries')).rejects.toThrow(/append-only/);
  });
});

describe('refunds', () => {
  const refund = (app: any, auth: object, paymentId: string, amount: number, key = `r-${Math.random()}`) =>
    app.inject({
      method: 'POST',
      url: '/v1/refunds',
      headers: { ...auth, 'idempotency-key': key },
      payload: { payment_id: paymentId, amount },
    });

  test('cannot refund a payment that is not captured', async () => {
    const { app, auth, payment } = await setup();
    const res = await refund(app, auth, payment.id, 100);
    expect(res.statusCode).toBe(409);
  });

  test('partial then full refund: statuses and ledger follow the webhooks', async () => {
    const { app, auth, payment, orderId } = await setup();
    await capture(app, orderId);

    const r1 = await refund(app, auth, payment.id, 20000);
    expect(r1.statusCode).toBe(201);
    expect(r1.json().status).toBe('processing');
    await app.inject(signedWebhook(refundEvent('refund.processed', { refundId: r1.json().gateway_refund_id, paymentId: 'pay_A', amount: 20000 })));
    await drain(pool);
    expect(await status(payment.id)).toBe('partially_refunded');

    const r2 = await refund(app, auth, payment.id, AMOUNT - 20000);
    expect(r2.statusCode).toBe(201);
    await app.inject(signedWebhook(refundEvent('refund.processed', { refundId: r2.json().gateway_refund_id, paymentId: 'pay_A', amount: AMOUNT - 20000 })));
    await drain(pool);
    expect(await status(payment.id)).toBe('refunded');

    // capture (+49900 payable) then refunds (-49900): merchant payable nets to 0
    const net = (await pool.query(`SELECT SUM(credit - debit)::bigint AS net FROM ledger_entries WHERE account LIKE 'merchant:%'`)).rows[0];
    expect(Number(net.net)).toBe(0);
  });

  test('two concurrent 60% refunds: exactly one succeeds', async () => {
    const { app, gateway, auth, payment, orderId } = await setup();
    await capture(app, orderId);
    const sixty = Math.round(AMOUNT * 0.6);

    const [a, b] = await Promise.all([refund(app, auth, payment.id, sixty, 'k1'), refund(app, auth, payment.id, sixty, 'k2')]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 422]);
    expect(gateway.createRefundCalls).toBe(1);
  });

  test('a retried refund request with the same key replays and does not refund twice', async () => {
    const { app, gateway, auth, payment, orderId } = await setup();
    await capture(app, orderId);
    const first = await refund(app, auth, payment.id, 1000, 'same-key');
    const again = await refund(app, auth, payment.id, 1000, 'same-key');
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    expect(gateway.createRefundCalls).toBe(1);
  });

  test('a gateway error releases the reserved amount', async () => {
    const { app, gateway, auth, payment, orderId } = await setup();
    await capture(app, orderId);
    gateway.failNextRefund = true;
    const failed = await refund(app, auth, payment.id, AMOUNT);
    expect(failed.statusCode).toBe(502);
    const retry = await refund(app, auth, payment.id, AMOUNT);
    expect(retry.statusCode).toBe(201);
  });

  test('a duplicate refund.processed webhook is ignored the second time', async () => {
    const { app, auth, payment, orderId } = await setup();
    await capture(app, orderId);
    const r = (await refund(app, auth, payment.id, 5000)).json();
    await app.inject(signedWebhook(refundEvent('refund.processed', { refundId: r.gateway_refund_id, paymentId: 'pay_A', amount: 5000 }), 'evt_r1'));
    await app.inject(signedWebhook(refundEvent('refund.processed', { refundId: r.gateway_refund_id, paymentId: 'pay_A', amount: 5000 }), 'evt_r2'));
    await drain(pool);
    expect(await count(`SELECT count(*)::int AS n FROM ledger_entries WHERE refund_id IS NOT NULL`)).toBe(2);
    expect((await pool.query(`SELECT status FROM inbox_events WHERE gateway_event_id = 'evt_r2'`)).rows[0].status).toBe('ignored');
  });
});

describe('idempotency crash recovery', () => {
  test('a key stuck in_progress past the timeout can be taken over by a retry', async () => {
    const { app, gateway, merchant } = await setup();
    const body = { amount: AMOUNT, currency: 'INR', merchant_order_ref: 'crashy' };
    const headers = { authorization: `Bearer ${merchant.apiKey}`, 'idempotency-key': 'stuck' };

    // First attempt "crashes" after claiming the key
    await app.inject({ method: 'POST', url: '/v1/payments', headers, payload: body });
    await pool.query(`UPDATE idempotency_keys SET status = 'in_progress', created_at = now() - interval '5 minutes' WHERE key = 'stuck'`);
    await pool.query(`DELETE FROM payments WHERE merchant_order_ref = 'crashy'`);

    const callsBefore = gateway.createOrderCalls;
    const retry = await app.inject({ method: 'POST', url: '/v1/payments', headers, payload: body });
    expect(retry.statusCode).toBe(201);
    expect(gateway.createOrderCalls).toBe(callsBefore + 1);
  });

  test('a fresh in_progress key still returns 409 (no takeover before the timeout)', async () => {
    const { app, merchant } = await setup();
    const body = { amount: AMOUNT, currency: 'INR', merchant_order_ref: 'x' };
    await pool.query(
      `INSERT INTO idempotency_keys (merchant_id, key, request_hash) VALUES ($1, 'fresh', $2)`,
      [merchant.id, sha256(`POST /v1/payments ${canonicalJson(body)}`)],
    );
    const res = await app.inject({
      method: 'POST',
      url: '/v1/payments',
      headers: { authorization: `Bearer ${merchant.apiKey}`, 'idempotency-key': 'fresh' },
      payload: body,
    });
    expect(res.statusCode).toBe(409);
  });
});

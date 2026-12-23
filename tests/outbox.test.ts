import { Pool } from 'pg';
import { deliverDue, MAX_DELIVERY_ATTEMPTS } from '../src/dispatcher';
import { signPayload, verifyPayGuardWebhook } from '../src/signing';
import { createMerchant, drain, paymentEvent, resetDb, setupTestDb, signedWebhook, testApp } from './helpers';
import { startMerchantServer } from './merchant-server';

let pool: Pool;
let merchantServer: Awaited<ReturnType<typeof startMerchantServer>>;
const SECRET = 'whsec_test';
const AMOUNT = 49900;

beforeAll(async () => {
  pool = await setupTestDb();
  merchantServer = await startMerchantServer();
});
afterAll(async () => {
  await merchantServer.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
  merchantServer.received.length = 0;
  merchantServer.setStatus(200);
});

const makeDue = () => pool.query(`UPDATE outbox SET next_attempt_at = now() WHERE status = 'pending'`);
const outboxRows = async () => (await pool.query('SELECT * FROM outbox ORDER BY id')).rows;

/** Payment created + captured webhook processed -> one outbox event waiting. */
async function capturedPayment(webhook: { url: string; secret: string } | null = { url: merchantServer.url, secret: SECRET }) {
  const { app } = testApp(pool);
  const m = await createMerchant(pool, 'shop', webhook ?? undefined);
  const res = await app.inject({
    method: 'POST',
    url: '/v1/payments',
    headers: { authorization: `Bearer ${m.apiKey}`, 'idempotency-key': `k-${Math.random()}` },
    payload: { amount: AMOUNT, currency: 'INR', merchant_order_ref: 'order_77' },
  });
  const payment = res.json();
  await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId: payment.gateway_order_id, paymentId: 'pay_X', amount: AMOUNT })));
  await drain(pool);
  return { app, merchant: m, payment };
}

describe('transactional outbox', () => {
  test('a processed capture writes exactly one outbox event in the same transaction', async () => {
    const { payment } = await capturedPayment();
    const rows = await outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: 'payment.captured', status: 'pending' });
    expect(rows[0].data).toMatchObject({ payment_id: payment.id, status: 'captured', merchant_order_ref: 'order_77' });
  });

  test('an ignored (late) event does not notify the merchant', async () => {
    const { app, payment } = await capturedPayment();
    await app.inject(signedWebhook(paymentEvent('payment.authorized', { orderId: payment.gateway_order_id, paymentId: 'pay_X', amount: AMOUNT })));
    await drain(pool);
    expect(await outboxRows()).toHaveLength(1); // still only the capture
  });
});

describe('merchant webhook delivery', () => {
  test('delivers a signed webhook the merchant can verify', async () => {
    await capturedPayment();
    expect(await deliverDue({ pool })).toBe(1);

    expect(merchantServer.received).toHaveLength(1);
    const { headers, body } = merchantServer.received[0];
    expect(verifyPayGuardWebhook(body, headers, SECRET)).toEqual({ ok: true });
    expect(JSON.parse(body)).toMatchObject({ type: 'payment.captured', data: { status: 'captured' } });
    expect(headers['x-payguard-event-id']).toBe(JSON.parse(body).id);
    expect((await outboxRows())[0]).toMatchObject({ status: 'delivered', attempts: 1, last_status_code: 200 });
  });

  test('a failing endpoint is retried with backoff and then delivered', async () => {
    await capturedPayment();
    merchantServer.setStatus(500);
    await deliverDue({ pool });
    let row = (await outboxRows())[0];
    expect(row).toMatchObject({ status: 'pending', attempts: 1, last_status_code: 500 });
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now());

    expect(await deliverDue({ pool })).toBe(0); // not due yet: backoff respected

    merchantServer.setStatus(200);
    await makeDue();
    await deliverDue({ pool });
    row = (await outboxRows())[0];
    expect(row).toMatchObject({ status: 'delivered', attempts: 2 });
  });

  test(`after ${MAX_DELIVERY_ATTEMPTS} failures the event goes to the dead-letter queue, and replay re-sends it`, async () => {
    const { app, merchant } = await capturedPayment();
    merchantServer.setStatus(503);
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i++) {
      await makeDue();
      await deliverDue({ pool });
    }
    expect((await outboxRows())[0]).toMatchObject({ status: 'dead', attempts: MAX_DELIVERY_ATTEMPTS });

    const auth = { authorization: `Bearer ${merchant.apiKey}` };
    const dead = await app.inject({ method: 'GET', url: '/v1/events?status=dead', headers: auth });
    expect(dead.json().events).toHaveLength(1);

    merchantServer.setStatus(200);
    const replay = await app.inject({ method: 'POST', url: `/v1/events/${dead.json().events[0].id}/replay`, headers: auth });
    expect(replay.statusCode).toBe(200);
    await deliverDue({ pool });
    expect((await outboxRows())[0].status).toBe('delivered');
  });

  test('a merchant cannot replay another merchant event', async () => {
    const { app } = await capturedPayment();
    const other = await createMerchant(pool, 'other');
    const id = (await outboxRows())[0].id;
    const res = await app.inject({ method: 'POST', url: `/v1/events/evt_${id}/replay`, headers: { authorization: `Bearer ${other.apiKey}` } });
    expect(res.statusCode).toBe(404);
  });

  test('3 dispatchers in parallel deliver each of 10 events exactly once', async () => {
    const m = await createMerchant(pool, 'bulk', { url: merchantServer.url, secret: SECRET });
    for (let i = 0; i < 10; i++) {
      await pool.query(`INSERT INTO outbox (merchant_id, event_type, data) VALUES ($1, 'payment.captured', $2)`, [m.id, JSON.stringify({ n: i })]);
    }
    await Promise.all([deliverDue({ pool }, 4), deliverDue({ pool }, 4), deliverDue({ pool }, 4)]);
    await deliverDue({ pool }); // anything left over

    expect(merchantServer.received).toHaveLength(10);
    const ids = merchantServer.received.map((r) => r.headers['x-payguard-event-id']);
    expect(new Set(ids).size).toBe(10);
  });

  test('a merchant without a webhook URL is skipped, not retried forever', async () => {
    await capturedPayment(null);
    await deliverDue({ pool });
    expect((await outboxRows())[0].status).toBe('skipped');
    expect(merchantServer.received).toHaveLength(0);
  });
});

describe('verifyPayGuardWebhook (for merchants)', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'payment.captured' });

  test('accepts a valid signature', () => {
    const { timestamp, signature } = signPayload(SECRET, body);
    expect(verifyPayGuardWebhook(body, { 'x-payguard-timestamp': timestamp, 'x-payguard-signature': signature }, SECRET)).toEqual({ ok: true });
  });

  test('rejects a tampered body', () => {
    const { timestamp, signature } = signPayload(SECRET, body);
    const r = verifyPayGuardWebhook(body.replace('captured', 'refunded'), { 'x-payguard-timestamp': timestamp, 'x-payguard-signature': signature }, SECRET);
    expect(r).toEqual({ ok: false, reason: 'bad_signature' });
  });

  test('rejects a replayed old delivery', () => {
    const old = Math.floor(Date.now() / 1000) - 3600;
    const { timestamp, signature } = signPayload(SECRET, body, old);
    const r = verifyPayGuardWebhook(body, { 'x-payguard-timestamp': timestamp, 'x-payguard-signature': signature }, SECRET);
    expect(r).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });
});

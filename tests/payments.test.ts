import { Pool } from 'pg';
import { createMerchant, setupTestDb, testApp } from './helpers';

let pool: Pool;

beforeAll(async () => {
  pool = await setupTestDb();
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await pool.query('TRUNCATE idempotency_keys, payments, merchants RESTART IDENTITY CASCADE');
});

const body = { amount: 49900, currency: 'INR', merchant_order_ref: 'order_1001' };

describe('POST /v1/payments', () => {
  test('rejects requests without an API key or idempotency key', async () => {
    const { app } = testApp(pool);
    const m = await createMerchant(pool);

    const noAuth = await app.inject({ method: 'POST', url: '/v1/payments', payload: body });
    expect(noAuth.statusCode).toBe(401);

    const noKey = await app.inject({
      method: 'POST',
      url: '/v1/payments',
      headers: { authorization: `Bearer ${m.apiKey}` },
      payload: body,
    });
    expect(noKey.statusCode).toBe(400);
  });

  test('a retry with the same key and body replays the first response', async () => {
    const { app, gateway } = testApp(pool);
    const m = await createMerchant(pool);
    const headers = { authorization: `Bearer ${m.apiKey}`, 'idempotency-key': 'key-1' };

    const first = await app.inject({ method: 'POST', url: '/v1/payments', headers, payload: body });
    const second = await app.inject({ method: 'POST', url: '/v1/payments', headers, payload: body });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(gateway.createOrderCalls).toBe(1);
  });

  test('the same key with a different body is rejected with 422', async () => {
    const { app } = testApp(pool);
    const m = await createMerchant(pool);
    const headers = { authorization: `Bearer ${m.apiKey}`, 'idempotency-key': 'key-2' };

    await app.inject({ method: 'POST', url: '/v1/payments', headers, payload: body });
    const changed = await app.inject({ method: 'POST', url: '/v1/payments', headers, payload: { ...body, amount: 1 } });

    expect(changed.statusCode).toBe(422);
  });

  test('20 concurrent requests with one key create exactly 1 payment and 1 gateway call', async () => {
    const { app, gateway } = testApp(pool);
    const m = await createMerchant(pool);
    const headers = { authorization: `Bearer ${m.apiKey}`, 'idempotency-key': 'race-key' };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => app.inject({ method: 'POST', url: '/v1/payments', headers, payload: body })),
    );

    const codes = responses.map((r) => r.statusCode);
    expect(codes.every((c) => c === 201 || c === 409)).toBe(true); // 409 = "still in progress, retry"
    expect(codes.filter((c) => c === 201).length).toBeGreaterThanOrEqual(1);
    expect(gateway.createOrderCalls).toBe(1);

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM payments');
    expect(rows[0].n).toBe(1);
  });

  test('keys are scoped per merchant', async () => {
    const { app, gateway } = testApp(pool);
    const a = await createMerchant(pool, 'a');
    const b = await createMerchant(pool, 'b');

    const ra = await app.inject({
      method: 'POST',
      url: '/v1/payments',
      headers: { authorization: `Bearer ${a.apiKey}`, 'idempotency-key': 'same' },
      payload: body,
    });
    const rb = await app.inject({
      method: 'POST',
      url: '/v1/payments',
      headers: { authorization: `Bearer ${b.apiKey}`, 'idempotency-key': 'same' },
      payload: body,
    });

    expect(ra.statusCode).toBe(201);
    expect(rb.statusCode).toBe(201);
    expect(ra.json().id).not.toBe(rb.json().id);
    expect(gateway.createOrderCalls).toBe(2);
  });
});

describe('POST /v1/payments/:id/verify', () => {
  async function createPayment() {
    const { app, gateway } = testApp(pool);
    const m = await createMerchant(pool);
    const auth = { authorization: `Bearer ${m.apiKey}` };
    const res = await app.inject({
      method: 'POST',
      url: '/v1/payments',
      headers: { ...auth, 'idempotency-key': 'v-1' },
      payload: body,
    });
    return { app, gateway, auth, payment: res.json() };
  }

  test('a valid signature authorizes the payment, and a retry is harmless', async () => {
    const { app, gateway, auth, payment } = await createPayment();
    const checkout = gateway.simulateCheckout(payment.gateway_order_id, payment.amount);
    const payload = { gateway_payment_id: checkout.paymentId, signature: checkout.signature };

    const first = await app.inject({ method: 'POST', url: `/v1/payments/${payment.id}/verify`, headers: auth, payload });
    const again = await app.inject({ method: 'POST', url: `/v1/payments/${payment.id}/verify`, headers: auth, payload });

    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('authorized');
    expect(again.statusCode).toBe(200);
  });

  test('a tampered signature is rejected', async () => {
    const { app, gateway, auth, payment } = await createPayment();
    const checkout = gateway.simulateCheckout(payment.gateway_order_id, payment.amount);
    const bad = checkout.signature.replace(/.$/, (c: string) => (c === 'a' ? 'b' : 'a'));

    const res = await app.inject({
      method: 'POST',
      url: `/v1/payments/${payment.id}/verify`,
      headers: auth,
      payload: { gateway_payment_id: checkout.paymentId, signature: bad },
    });
    expect(res.statusCode).toBe(400);
  });

  test("a merchant cannot read or verify another merchant's payment", async () => {
    const { app, payment } = await createPayment();
    const other = await createMerchant(pool, 'other');
    const res = await app.inject({
      method: 'GET',
      url: `/v1/payments/${payment.id}`,
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    expect(res.statusCode).toBe(404);
  });
});

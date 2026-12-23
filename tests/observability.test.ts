import { Pool } from 'pg';
import { buildApp } from '../src/app';
import { MockGateway } from '../src/gateway/mock';
import { createMerchant, drain, paymentEvent, resetDb, setupTestDb, signedWebhook, testApp } from './helpers';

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

const metric = (text: string, name: string) => {
  const line = text.split('\n').find((l) => l.startsWith(`${name} `));
  return line ? Number(line.split(' ')[1]) : undefined;
};

describe('request ids', () => {
  test('a request id is generated and returned', async () => {
    const { app } = testApp(pool);
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("a caller's X-Request-Id is kept, a malformed one is replaced", async () => {
    const { app } = testApp(pool);
    const kept = await app.inject({ method: 'GET', url: '/health', headers: { 'x-request-id': 'shop-req-42' } });
    expect(kept.headers['x-request-id']).toBe('shop-req-42');
    const replaced = await app.inject({ method: 'GET', url: '/health', headers: { 'x-request-id': 'bad id\nwith newline' } });
    expect(replaced.headers['x-request-id']).not.toContain('bad');
  });
});

describe('GET /metrics', () => {
  test('reports queue health from the database and HTTP counts', async () => {
    const { app } = testApp(pool);
    const m = await createMerchant(pool, 'shop', { url: 'http://127.0.0.1:9/never', secret: 's' });
    const pay = await app.inject({
      method: 'POST',
      url: '/v1/payments',
      headers: { authorization: `Bearer ${m.apiKey}`, 'idempotency-key': 'm1' },
      payload: { amount: 100, currency: 'INR', merchant_order_ref: 'o' },
    });
    await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId: pay.json().gateway_order_id, paymentId: 'pay_m', amount: 100 })));
    await drain(pool);
    await pool.query(`UPDATE outbox SET status = 'dead', attempts = 8`);

    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toContain('payguard_inbox_events{status="processed"} 1');
    expect(metric(res.body, 'payguard_outbox_dead_letter')).toBe(1);
    expect(metric(res.body, 'payguard_outbox_delivery_retries')).toBe(8);
    expect(res.body).toMatch(/payguard_http_requests_total\{method="POST",route="\/v1\/payments",status="201"\} 1/);
    expect(res.body).toContain('payguard_http_request_duration_seconds_count{route="/v1/payments"} 1');
  });

  test('is protected when a metrics token is configured', async () => {
    const app = buildApp({ pool, gateway: new MockGateway('x', 0), logger: false, metricsToken: 'tok' });
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer tok' } })).statusCode).toBe(200);
  });
});

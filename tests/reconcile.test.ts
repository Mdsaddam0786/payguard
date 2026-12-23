import { Pool } from 'pg';
import { reconcile } from '../src/reconcile';
import { createMerchant, drain, paymentEvent, resetDb, setupTestDb, signedWebhook, testApp } from './helpers';

let pool: Pool;
const AMOUNT = 49900;
const window = () => ({ from: new Date(Date.now() - 3600_000), to: new Date(Date.now() + 60_000) });

beforeAll(async () => {
  pool = await setupTestDb();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

async function setup() {
  const { app, gateway } = testApp(pool);
  const m = await createMerchant(pool);
  const res = await app.inject({
    method: 'POST',
    url: '/v1/payments',
    headers: { authorization: `Bearer ${m.apiKey}`, 'idempotency-key': `k-${Math.random()}` },
    payload: { amount: AMOUNT, currency: 'INR', merchant_order_ref: 'order_r' },
  });
  return { app, gateway, payment: res.json() };
}

const status = async (id: string) => (await pool.query('SELECT status FROM payments WHERE id = $1', [id])).rows[0].status;

describe('reconciliation', () => {
  test('everything matching -> 0 mismatches', async () => {
    const { app, gateway, payment } = await setup();
    await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId: payment.gateway_order_id, paymentId: 'pay_1', amount: AMOUNT })));
    await drain(pool);
    gateway.setGatewayPayment({ paymentId: 'pay_1', orderId: payment.gateway_order_id, status: 'captured', amount: AMOUNT });

    const r = await reconcile(pool, gateway, window());
    expect(r.checked).toBe(1);
    expect(r.mismatches).toHaveLength(0);
  });

  test('a lost capture webhook is detected and repaired through the normal pipeline', async () => {
    const { gateway, payment } = await setup();
    // The customer paid, but the webhook never reached us
    gateway.setGatewayPayment({ paymentId: 'pay_lost', orderId: payment.gateway_order_id, status: 'captured', amount: AMOUNT });

    const r = await reconcile(pool, gateway, window());
    expect(r.mismatches).toEqual([expect.objectContaining({ kind: 'missing_capture', paymentId: payment.id, repaired: true })]);

    await drain(pool); // the worker applies the synthetic event like any webhook
    expect(await status(payment.id)).toBe('captured');
    expect((await pool.query('SELECT count(*)::int AS n FROM ledger_entries')).rows[0].n).toBe(2);
    expect((await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE event_type = 'payment.captured'`)).rows[0].n).toBe(1);

    // Running again finds nothing and repairs nothing twice
    const again = await reconcile(pool, gateway, window());
    expect(again.mismatches).toHaveLength(0);
  });

  test('reconciling twice before the worker runs does not queue two repairs', async () => {
    const { gateway, payment } = await setup();
    gateway.setGatewayPayment({ paymentId: 'pay_twice', orderId: payment.gateway_order_id, status: 'captured', amount: AMOUNT });
    await reconcile(pool, gateway, window());
    await reconcile(pool, gateway, window());
    expect((await pool.query(`SELECT count(*)::int AS n FROM inbox_events WHERE gateway_event_id LIKE 'recon:%'`)).rows[0].n).toBe(1);
  });

  test('a gateway payment for an order we never saved is reported as unknown_order', async () => {
    const { gateway } = await setup();
    gateway.setGatewayPayment({ paymentId: 'pay_orphan', orderId: 'order_nobody_knows', status: 'captured', amount: 100 });
    const r = await reconcile(pool, gateway, window());
    expect(r.mismatches.map((m) => m.kind)).toContain('unknown_order');
  });

  test('we say captured but the gateway says failed -> status_mismatch, not auto-fixed', async () => {
    const { app, gateway, payment } = await setup();
    await app.inject(signedWebhook(paymentEvent('payment.captured', { orderId: payment.gateway_order_id, paymentId: 'pay_2', amount: AMOUNT })));
    await drain(pool);
    gateway.setGatewayPayment({ paymentId: 'pay_2', orderId: payment.gateway_order_id, status: 'failed', amount: AMOUNT });

    const r = await reconcile(pool, gateway, window());
    expect(r.mismatches).toEqual([expect.objectContaining({ kind: 'status_mismatch', repaired: false })]);
    expect(await status(payment.id)).toBe('captured');
  });

  test('an amount difference is reported as amount_mismatch', async () => {
    const { gateway, payment } = await setup();
    gateway.setGatewayPayment({ paymentId: 'pay_3', orderId: payment.gateway_order_id, status: 'captured', amount: AMOUNT - 1 });
    const r = await reconcile(pool, gateway, window());
    expect(r.mismatches.map((m) => m.kind)).toEqual(['amount_mismatch']);
  });

  test('a run and its mismatches are saved for review', async () => {
    const { gateway } = await setup();
    gateway.setGatewayPayment({ paymentId: 'pay_o', orderId: 'order_x', status: 'captured', amount: 100 });
    const r = await reconcile(pool, gateway, window());
    const run = (await pool.query('SELECT * FROM reconciliation_runs WHERE id = $1', [r.runId])).rows[0];
    expect(run).toMatchObject({ checked: 1, mismatches: 1 });
    expect(run.finished_at).not.toBeNull();
  });
});

import { randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';
import { migrate } from '../scripts/migrate';
import { buildApp } from '../src/app';
import { hmacSha256, newApiKey, sha256 } from '../src/crypto';
import { MockGateway } from '../src/gateway/mock';
import { processNextEvent } from '../src/processor';

const TABLES =
  'reconciliation_mismatches, reconciliation_runs, outbox, ledger_entries, refunds, inbox_events, idempotency_keys, payments, merchants';

/** Creates the test database if missing, migrates it and empties the tables. */
export async function setupTestDb(): Promise<Pool> {
  const url = new URL(process.env.DATABASE_URL!);
  const dbName = url.pathname.slice(1);
  const admin = new Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  await migrate(url.toString(), () => {});
  const pool = new Pool({ connectionString: url.toString(), max: 30 });
  await resetDb(pool);
  return pool;
}

/** TRUNCATE doesn't fire the ledger's append-only row triggers, so tests can reset freely. */
export async function resetDb(pool: Pool) {
  await pool.query(`TRUNCATE ${TABLES} RESTART IDENTITY CASCADE`);
}

export async function createMerchant(pool: Pool, name = 'test-merchant', webhook?: { url: string; secret: string }) {
  const apiKey = newApiKey();
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO merchants (name, api_key_hash, webhook_url, webhook_secret) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, sha256(apiKey), webhook?.url ?? null, webhook?.secret ?? null],
  );
  return { id: rows[0].id, apiKey };
}

export function testApp(pool: Pool) {
  const gateway = new MockGateway(process.env.MOCK_GATEWAY_SECRET!, 50);
  const app = buildApp({ pool, gateway, logger: false });
  return { app, gateway };
}

/** Run the worker until no due events are left. */
export async function drain(pool: Pool) {
  for (let i = 0; i < 1000; i++) {
    if ((await processNextEvent(pool)) === 'empty') return;
  }
  throw new Error('drain did not finish');
}

/** Make every pending event due now (skips the backoff wait in tests). */
export async function makeRetriesDue(pool: Pool) {
  await pool.query(`UPDATE inbox_events SET next_attempt_at = now() WHERE status = 'pending'`);
}

// ---- Razorpay-format webhooks, signed with the mock secret ----

export const paymentEvent = (
  type: 'payment.authorized' | 'payment.captured' | 'payment.failed',
  p: { orderId: string; paymentId: string; amount: number },
) => ({
  event: type,
  payload: { payment: { entity: { id: p.paymentId, order_id: p.orderId, amount: p.amount, status: type.split('.')[1] } } },
});

export const refundEvent = (
  type: 'refund.processed' | 'refund.failed',
  r: { refundId: string; paymentId: string; amount: number },
) => ({
  event: type,
  payload: { refund: { entity: { id: r.refundId, payment_id: r.paymentId, amount: r.amount } } },
});

export function signedWebhook(payload: object, eventId = `evt_${randomBytes(6).toString('hex')}`, secret = process.env.MOCK_GATEWAY_SECRET!) {
  const body = JSON.stringify(payload);
  return {
    method: 'POST' as const,
    url: '/webhooks/mock',
    payload: body,
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': hmacSha256(secret, body),
      'x-razorpay-event-id': eventId,
    },
  };
}

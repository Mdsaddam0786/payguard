import { ChildProcess, spawn } from 'node:child_process';
import { createServer, Server } from 'node:http';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import { migrate } from '../scripts/migrate';
import { hmacSha256, newApiKey, sha256 } from '../src/crypto';

export const ROOT = join(__dirname, '..');
export const DB_URL = process.env.LOAD_DATABASE_URL ?? 'postgres://payguard:payguard@localhost:5434/payguard_load';
export const API_PORT = 4100;
export const RECEIVER_PORT = 4600;
export const API = `http://127.0.0.1:${API_PORT}`;
export const GATEWAY_SECRET = 'load_gateway_secret';
export const MERCHANT_SECRET = 'whsec_load';
export const AMOUNT = 49900;
export const GATEWAY_LATENCY_MS = 50;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- processes under test ----------

/** Runs src/server.ts or src/worker.ts as a real, separate OS process. */
export function startProcess(script: 'src/server.ts' | 'src/worker.ts'): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: DB_URL,
      PORT: String(API_PORT),
      GATEWAY: 'mock',
      MOCK_GATEWAY_SECRET: GATEWAY_SECRET,
      MOCK_GATEWAY_LATENCY_MS: String(GATEWAY_LATENCY_MS),
      LOG_LEVEL: 'warn',
      WORKER_CONCURRENCY: process.env.WORKER_CONCURRENCY ?? '4',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}

/** SIGKILL = no cleanup, no graceful shutdown: the same as a crash or an OOM kill. */
export function killProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  });
}

export async function waitForApi(timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(`${API}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error('API did not start');
}

// ---------- fake merchant endpoint ----------

export class Receiver {
  private server?: Server;
  ids: string[] = [];

  async up() {
    if (this.server) return;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        this.ids.push(String(req.headers['x-payguard-event-id']));
        res.end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(RECEIVER_PORT, '127.0.0.1', () => r()));
    this.server = server;
  }

  async down() {
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }

  reset() {
    this.ids = [];
  }

  get distinct() {
    return new Set(this.ids).size;
  }
}

// ---------- database ----------

const TABLES =
  'reconciliation_mismatches, reconciliation_runs, outbox, ledger_entries, refunds, inbox_events, idempotency_keys, payments, merchants';

export async function setupDb(): Promise<Pool> {
  const url = new URL(DB_URL);
  const name = url.pathname.slice(1);
  const admin = new Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  await migrate(DB_URL, () => {});
  return new Pool({ connectionString: DB_URL, max: 5 });
}

export const resetDb = (pool: Pool) => pool.query(`TRUNCATE ${TABLES} RESTART IDENTITY CASCADE`);

export async function createMerchant(pool: Pool) {
  const apiKey = newApiKey();
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO merchants (name, api_key_hash, webhook_url, webhook_secret) VALUES ('load-test', $1, $2, $3) RETURNING id`,
    [sha256(apiKey), `http://127.0.0.1:${RECEIVER_PORT}/webhooks/payguard`, MERCHANT_SECRET],
  );
  return { id: rows[0].id, apiKey };
}

export async function count(pool: Pool, sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query(sql, params)).rows[0].n);
}

export async function waitFor(what: string, fn: () => Promise<boolean>, timeoutMs: number): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return Date.now() - start;
    await sleep(100);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for: ${what}`);
}

// ---------- HTTP client ----------

export type Timed = { ms: number; status: number; body: string };

export async function timed(fn: () => Promise<Response>): Promise<Timed> {
  const start = performance.now();
  try {
    const res = await fn();
    const body = await res.text();
    return { ms: performance.now() - start, status: res.status, body };
  } catch (err) {
    return { ms: performance.now() - start, status: 0, body: (err as Error).message };
  }
}

export const createPayment = (apiKey: string, idempotencyKey: string, ref: string) =>
  timed(() =>
    fetch(`${API}/v1/payments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'idempotency-key': idempotencyKey, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: AMOUNT, currency: 'INR', merchant_order_ref: ref }),
    }),
  );

/** A Razorpay-format payment.captured webhook, signed like the gateway signs it. */
export const sendCapture = (orderId: string, paymentId: string, eventId: string) => {
  const body = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount: AMOUNT, status: 'captured' } } },
  });
  return timed(() =>
    fetch(`${API}/webhooks/mock`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': hmacSha256(GATEWAY_SECRET, body),
        'x-razorpay-event-id': eventId,
      },
      body,
    }),
  );
};

/** At most `concurrency` requests in flight (closed model). */
export async function withConcurrency<T>(n: number, concurrency: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(n);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, n) }, async () => {
      for (let i = next++; i < n; i = next++) out[i] = await fn(i);
    }),
  );
  return out;
}

/** Start one request every 1/rps seconds whether or not earlier ones finished (open model). */
export async function atRate<T>(n: number, rps: number, fn: (i: number) => Promise<T>): Promise<{ results: T[]; seconds: number }> {
  const start = performance.now();
  const pending: Promise<T>[] = [];
  for (let i = 0; i < n; i++) {
    const wait = start + (i * 1000) / rps - performance.now();
    if (wait > 1) await sleep(wait);
    pending.push(fn(i));
  }
  const results = await Promise.all(pending);
  return { results, seconds: (performance.now() - start) / 1000 };
}

export function latency(ms: number[]) {
  const s = [...ms].sort((a, b) => a - b);
  const p = (q: number) => Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]);
  return { p50: p(0.5), p95: p(0.95), p99: p(0.99), max: Math.round(s[s.length - 1]) };
}

// ---------- results ----------

export type Check = { name: string; expected: number | string; actual: number | string; ok: boolean };
export const check = (name: string, expected: number | string, actual: number | string): Check => ({
  name,
  expected,
  actual,
  ok: expected === actual,
});

export type ScenarioResult = {
  key: string;
  title: string;
  metrics: Record<string, string | number>;
  checks: Check[];
  error?: string;
  measuredAt?: string;
};

export async function ledgerChecks(pool: Pool, payments: number): Promise<Check[]> {
  const sums = (await pool.query(`SELECT coalesce(sum(debit),0)::bigint AS d, coalesce(sum(credit),0)::bigint AS c FROM ledger_entries`)).rows[0];
  const wrong = await count(
    pool,
    `SELECT count(*) AS n FROM (SELECT payment_id FROM ledger_entries GROUP BY payment_id HAVING count(*) <> 2) x`,
  );
  return [
    check('ledger rows (2 per capture)', payments * 2, await count(pool, 'SELECT count(*) AS n FROM ledger_entries')),
    check('ledger debits = credits', String(sums.d), String(sums.c)),
    check('payments with a wrong number of ledger rows', 0, wrong),
  ];
}

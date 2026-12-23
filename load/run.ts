/**
 * Load and chaos tests against REAL processes: the API server and the worker run as
 * separate OS processes on a separate database (payguard_load); this script is the
 * client, the fake merchant endpoint, and the chaos monkey. Results are verified in
 * the database, not just from HTTP status codes.
 *
 *   npm run load                           -> all scenarios (merchant outage = 120 s)
 *   npm run load -- storm samekey          -> some scenarios
 *   npm run load -- outage --down-seconds 30
 */
import { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  atRate,
  check,
  count,
  createMerchant,
  createPayment,
  GATEWAY_LATENCY_MS,
  killProcess,
  latency,
  ledgerChecks,
  Receiver,
  resetDb,
  ROOT,
  ScenarioResult,
  sendCapture,
  setupDb,
  sleep,
  startProcess,
  waitFor,
  waitForApi,
  withConcurrency,
} from './lib';

type Ctx = { pool: Pool; receiver: Receiver; worker: ChildProcess; merchant: { id: string; apiKey: string } };

const args = process.argv.slice(2);
const downIdx = args.indexOf('--down-seconds');
const DOWN_SECONDS = downIdx >= 0 ? Number(args[downIdx + 1]) : 120;

const statusCounts = (rs: { status: number }[]) =>
  rs.reduce<Record<number, number>>((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {});

// 1. ------------------------------------------------------------------------------
async function storm(ctx: Ctx): Promise<ScenarioResult> {
  const N = 500;
  const { pool, receiver, merchant } = ctx;
  const pay = JSON.parse((await createPayment(merchant.apiKey, 'storm-1', 'storm')).body);

  const start = performance.now();
  const res = await Promise.all(Array.from({ length: N }, () => sendCapture(pay.gateway_order_id, 'pay_storm', 'evt_storm_1')));
  const wallMs = performance.now() - start;
  await waitFor('the capture to be delivered to the merchant', async () => receiver.ids.length >= 1, 30_000);
  await sleep(1500); // give any (wrong) extra processing/delivery time to show up

  const firstSeen = res.filter((r) => r.status === 200 && JSON.parse(r.body).duplicate === false).length;
  const lat = latency(res.map((r) => r.ms));
  return {
    key: 'storm',
    title: `Duplicate storm: the same webhook ${N}x at once`,
    metrics: {
      'concurrent deliveries': N,
      'webhook latency p50 / p95 / p99 (ms)': `${lat.p50} / ${lat.p95} / ${lat.p99}`,
      'all accepted in (ms)': Math.round(wallMs),
    },
    checks: [
      check('HTTP 200 responses', N, res.filter((r) => r.status === 200).length),
      check('responses saying "first time seen"', 1, firstSeen),
      check('inbox rows stored', 1, await count(pool, 'SELECT count(*) AS n FROM inbox_events')),
      check('payment status', 'captured', (await pool.query('SELECT status FROM payments WHERE id = $1', [pay.id])).rows[0].status),
      ...(await ledgerChecks(pool, 1)),
      check('merchant notifications created', 1, await count(pool, 'SELECT count(*) AS n FROM outbox')),
      check('merchant deliveries received', 1, receiver.ids.length),
    ],
  };
}

// 2. ------------------------------------------------------------------------------
async function samekey(ctx: Ctx): Promise<ScenarioResult> {
  const N = 100;
  const { pool, merchant } = ctx;
  const res = await Promise.all(Array.from({ length: N }, () => createPayment(merchant.apiKey, 'same-key-1', 'samekey')));
  // A client that got 409 retries; after the first request finishes, every retry is a replay
  const retries = await Promise.all(Array.from({ length: N }, () => createPayment(merchant.apiKey, 'same-key-1', 'samekey')));

  const ids = new Set([...res, ...retries].filter((r) => r.status === 201).map((r) => JSON.parse(r.body).id));
  const sc = statusCounts(res);
  const lat = latency(res.map((r) => r.ms));
  return {
    key: 'samekey',
    title: `Same idempotency key from ${N} concurrent clients`,
    metrics: {
      'concurrent requests': N,
      '201 (created or replayed) / 409 (in progress)': `${sc[201] ?? 0} / ${sc[409] ?? 0}`,
      'latency p50 / p95 (ms)': `${lat.p50} / ${lat.p95}`,
    },
    checks: [
      check('payments created', 1, await count(pool, `SELECT count(*) AS n FROM payments WHERE merchant_order_ref = 'samekey'`)),
      check('gateway orders created', 1, await count(pool, `SELECT count(DISTINCT gateway_order_id) AS n FROM payments`)),
      check('distinct payment ids returned', 1, ids.size),
      check('responses other than 201/409', 0, N - (sc[201] ?? 0) - (sc[409] ?? 0)),
      check('retries after completion that replayed (201)', N, retries.filter((r) => r.status === 201).length),
    ],
  };
}

// 3. ------------------------------------------------------------------------------
async function steady(ctx: Ctx): Promise<ScenarioResult> {
  const N = 1000;
  const RPS = 100;
  const { pool, receiver, merchant } = ctx;

  const created = await atRate(N, RPS, (i) => createPayment(merchant.apiKey, `steady-${i}`, `steady-${i}`));
  const payments = created.results.filter((r) => r.status === 201).map((r) => JSON.parse(r.body));

  const hooksStart = Date.now();
  const hooks = await atRate(payments.length, 2 * RPS, (i) =>
    sendCapture(payments[i].gateway_order_id, `pay_steady_${i}`, `evt_steady_${i}`),
  );
  const hooksDone = Date.now();
  await waitFor('all captures processed', async () => (await count(pool, `SELECT count(*) AS n FROM payments WHERE status = 'captured'`)) === N, 120_000);
  const lagMs = Date.now() - hooksDone;
  const endToEndS = (Date.now() - hooksStart) / 1000;
  await waitFor('all merchant deliveries', async () => receiver.distinct >= N, 120_000);

  const pl = latency(created.results.map((r) => r.ms));
  const wl = latency(hooks.results.map((r) => r.ms));
  return {
    key: 'steady',
    title: `${N} payments at a steady ${RPS} req/s, then ${N} capture webhooks`,
    metrics: {
      'create payment p50 / p95 / p99 (ms)': `${pl.p50} / ${pl.p95} / ${pl.p99}`,
      'achieved rate (req/s)': Math.round(N / created.seconds),
      'webhook intake p50 / p95 / p99 (ms)': `${wl.p50} / ${wl.p95} / ${wl.p99}`,
      'worker lag after the last webhook (ms)': lagMs,
      'all captured within (s) of the first webhook': endToEndS.toFixed(1),
    },
    checks: [
      check('create payment errors', 0, N - payments.length),
      check('webhook errors', 0, hooks.results.filter((r) => r.status !== 200).length),
      check('payments captured', N, await count(pool, `SELECT count(*) AS n FROM payments WHERE status = 'captured'`)),
      ...(await ledgerChecks(pool, N)),
      check('distinct merchant deliveries', N, receiver.distinct),
    ],
  };
}

// 4. ------------------------------------------------------------------------------
async function killworker(ctx: Ctx): Promise<ScenarioResult> {
  const N = 1000;
  const { pool, receiver, merchant } = ctx;
  const created = await withConcurrency(N, 50, (i) => createPayment(merchant.apiKey, `kill-${i}`, `kill-${i}`));
  const payments = created.filter((r) => r.status === 201).map((r) => JSON.parse(r.body));

  const sending = withConcurrency(payments.length, 50, (i) => sendCapture(payments[i].gateway_order_id, `pay_kill_${i}`, `evt_kill_${i}`));
  await waitFor('30% processed', async () => (await count(pool, `SELECT count(*) AS n FROM inbox_events WHERE status = 'processed'`)) >= N * 0.3, 60_000);
  await killProcess(ctx.worker); // crash: mid-transaction and mid-HTTP-delivery
  const atKill = await count(pool, `SELECT count(*) AS n FROM inbox_events WHERE status = 'processed'`);
  const hooks = await sending;
  await sleep(2000);
  const whileDown = await count(pool, `SELECT count(*) AS n FROM inbox_events WHERE status = 'processed'`);

  ctx.worker = startProcess('src/worker.ts');
  const restartAt = Date.now();
  await waitFor('all events processed after restart', async () => (await count(pool, `SELECT count(*) AS n FROM inbox_events WHERE status = 'processed'`)) === N, 120_000);
  const recoverMs = Date.now() - restartAt;
  // events leased by the killed worker wait for the 60 s lease to expire
  await waitFor('all merchant deliveries', async () => receiver.distinct >= N, 180_000);
  const deliverMs = Date.now() - restartAt;

  return {
    key: 'killworker',
    title: `Worker killed (SIGKILL) mid-run with ${N} events, then restarted`,
    metrics: {
      'events processed when killed': atKill,
      'processed while the worker was down': whileDown - atKill,
      'all events processed after restart (ms)': recoverMs,
      'backlog drain rate after restart (events/s)': Math.round((N - atKill) / (recoverMs / 1000)),
      'all merchant deliveries after restart (ms)': deliverMs,
      'duplicate merchant deliveries (at-least-once)': receiver.ids.length - receiver.distinct,
    },
    checks: [
      check('webhooks accepted', N, hooks.filter((r) => r.status === 200).length),
      check('events processed', N, await count(pool, `SELECT count(*) AS n FROM inbox_events WHERE status = 'processed'`)),
      check('events failed', 0, await count(pool, `SELECT count(*) AS n FROM inbox_events WHERE status = 'failed'`)),
      check('payments captured', N, await count(pool, `SELECT count(*) AS n FROM payments WHERE status = 'captured'`)),
      ...(await ledgerChecks(pool, N)),
      check('merchant notifications (1 per payment)', N, await count(pool, 'SELECT count(*) AS n FROM outbox')),
      check('distinct merchant deliveries', N, receiver.distinct),
    ],
  };
}

// 5. ------------------------------------------------------------------------------
async function outage(ctx: Ctx): Promise<ScenarioResult> {
  const N = 200;
  const { pool, receiver, merchant } = ctx;
  await receiver.down();
  const downAt = Date.now();

  const created = await withConcurrency(N, 50, (i) => createPayment(merchant.apiKey, `out-${i}`, `out-${i}`));
  const payments = created.filter((r) => r.status === 201).map((r) => JSON.parse(r.body));
  await withConcurrency(payments.length, 50, (i) => sendCapture(payments[i].gateway_order_id, `pay_out_${i}`, `evt_out_${i}`));
  await waitFor('all captures processed', async () => (await count(pool, `SELECT count(*) AS n FROM payments WHERE status = 'captured'`)) === N, 60_000);

  const left = DOWN_SECONDS * 1000 - (Date.now() - downAt);
  if (left > 0) await sleep(left);
  const attemptsDuringOutage = await count(pool, 'SELECT coalesce(sum(attempts),0) AS n FROM outbox');
  const deliveredDuringOutage = await count(pool, `SELECT count(*) AS n FROM outbox WHERE status = 'delivered'`);

  await receiver.up();
  const upAt = Date.now();
  await waitFor('all deliveries after recovery', async () => (await count(pool, `SELECT count(*) AS n FROM outbox WHERE status = 'delivered'`)) === N, 900_000);
  const recoverMs = Date.now() - upAt;
  const maxAttempts = await count(pool, 'SELECT max(attempts) AS n FROM outbox');

  return {
    key: 'outage',
    title: `Merchant endpoint down for ${DOWN_SECONDS} s with ${N} notifications queued`,
    metrics: {
      'failed delivery attempts during the outage': attemptsDuringOutage,
      'all delivered after the endpoint came back (s)': (recoverMs / 1000).toFixed(1),
      'max attempts for one notification': maxAttempts,
    },
    checks: [
      check('delivered during the outage', 0, deliveredDuringOutage),
      check('notifications delivered', N, await count(pool, `SELECT count(*) AS n FROM outbox WHERE status = 'delivered'`)),
      check('dead-lettered', 0, await count(pool, `SELECT count(*) AS n FROM outbox WHERE status = 'dead'`)),
      check('distinct merchant deliveries', N, receiver.distinct),
    ],
  };
}

const SCENARIOS: Record<string, (ctx: Ctx) => Promise<ScenarioResult>> = { storm, samekey, steady, killworker, outage };

async function main() {
  const chosen = args.filter((a) => a in SCENARIOS);
  const keys = chosen.length ? chosen : Object.keys(SCENARIOS);

  const pool = await setupDb();
  const pg = (await pool.query<{ v: string }>(`SELECT current_setting('server_version') AS v`)).rows[0].v;
  const receiver = new Receiver();
  const server = startProcess('src/server.ts');
  const ctx: Ctx = { pool, receiver, worker: startProcess('src/worker.ts'), merchant: { id: '', apiKey: '' } };
  const results: ScenarioResult[] = [];

  try {
    await waitForApi();
    for (const key of keys) {
      await resetDb(pool);
      receiver.reset();
      await receiver.up();
      ctx.merchant = await createMerchant(pool);
      process.stdout.write(`\n▶ ${key} ... `);
      const t = Date.now();
      try {
        results.push(await SCENARIOS[key](ctx));
      } catch (err) {
        results.push({ key, title: key, metrics: {}, checks: [], error: (err as Error).message });
      }
      const r = results[results.length - 1];
      r.measuredAt = new Date().toISOString();
      const ok = !r.error && r.checks.every((c) => c.ok);
      console.log(`${ok ? 'PASS' : 'FAIL'} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
      for (const [k, v] of Object.entries(r.metrics)) console.log(`   ${k}: ${v}`);
      for (const c of r.checks) console.log(`   ${c.ok ? '✓' : '✗'} ${c.name}: ${c.actual}${c.ok ? '' : ` (expected ${c.expected})`}`);
      if (r.error) console.log(`   ✗ ${r.error}`);
    }
  } finally {
    await killProcess(ctx.worker);
    await killProcess(server);
    await receiver.down();
    await pool.end();
  }

  const env = {
    date: new Date().toISOString(),
    cpu: `${cpus()[0].model.trim()} (${cpus().length} logical cores)`,
    ram_gb: Math.round(totalmem() / 2 ** 30),
    os: `${process.platform} ${process.arch}`,
    node: process.version,
    postgres: pg,
    setup: `1 API process + 1 worker process (${process.env.WORKER_CONCURRENCY ?? 4} inbox loops) + Postgres in Docker, all on one machine; mock gateway with ${GATEWAY_LATENCY_MS} ms simulated latency`,
  };
  const dir = join(ROOT, 'load', 'results');
  mkdirSync(dir, { recursive: true });
  // Running a subset updates only those scenarios and keeps the rest of the saved results
  const file = join(dir, 'latest.json');
  const saved: ScenarioResult[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).results : [];
  const merged = Object.keys(SCENARIOS)
    .map((k) => results.find((r) => r.key === k) ?? saved.find((r) => r.key === k))
    .filter((r): r is ScenarioResult => Boolean(r));
  writeFileSync(file, JSON.stringify({ env, results: merged }, null, 2));
  writeFileSync(join(ROOT, 'load', 'RESULTS.md'), toMarkdown(env, merged));
  console.log(`\nSaved load/results/latest.json and load/RESULTS.md`);
  if (results.some((r) => r.error || r.checks.some((c) => !c.ok))) process.exit(1);
}

function toMarkdown(env: Record<string, string | number>, results: ScenarioResult[]): string {
  const lines = [
    '# PayGuard load and chaos test results',
    '',
    'Generated by `npm run load` (see [run.ts](run.ts)). Every number below was measured, and every check was verified in the database.',
    '',
    ...Object.entries(env).map(([k, v]) => `- **${k}:** ${v}`),
    '',
  ];
  for (const r of results) {
    const ok = !r.error && r.checks.every((c) => c.ok);
    lines.push(`## ${ok ? '✅' : '❌'} ${r.title}`, '', `_Measured ${r.measuredAt ?? 'n/a'}_`, '', '| Metric | Value |', '|---|---|');
    for (const [k, v] of Object.entries(r.metrics)) lines.push(`| ${k} | ${v} |`);
    lines.push('', '| Check | Expected | Actual |', '|---|---|---|');
    for (const c of r.checks) lines.push(`| ${c.ok ? '✓' : '✗'} ${c.name} | ${c.expected} | ${c.actual} |`);
    if (r.error) lines.push('', `**Error:** ${r.error}`);
    lines.push('');
  }
  return lines.join('\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

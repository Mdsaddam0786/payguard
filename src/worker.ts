import { loadConfig } from './config';
import { createPool } from './db';
import { deliverDue } from './dispatcher';
import { processNextEvent } from './processor';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Two loops in one process:
 * - inbox: gateway events -> state machine -> ledger + outbox
 * - outbox: deliver merchant webhooks
 * Run several worker processes if needed: SKIP LOCKED keeps them from clashing.
 */
async function main() {
  const cfg = loadConfig();
  const pool = createPool(cfg.DATABASE_URL);
  let running = true;
  const stop = () => {
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const log = (m: string) => console.log(m);

  const inboxLoop = async () => {
    while (running) {
      try {
        if ((await processNextEvent(pool, log)) === 'empty') await sleep(500);
      } catch (err) {
        console.error('inbox loop error', err);
        await sleep(2000);
      }
    }
  };
  const outboxLoop = async () => {
    while (running) {
      try {
        if ((await deliverDue({ pool, log })) === 0) await sleep(500);
      } catch (err) {
        console.error('outbox loop error', err);
        await sleep(2000);
      }
    }
  };

  console.log(`worker started (${cfg.WORKER_CONCURRENCY} inbox loops + outbox)`);
  await Promise.all([...Array.from({ length: cfg.WORKER_CONCURRENCY }, inboxLoop), outboxLoop()]);
  await pool.end();
  console.log('worker stopped');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

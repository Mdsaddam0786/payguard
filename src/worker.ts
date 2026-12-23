import { loadConfig } from './config';
import { createPool } from './db';
import { processNextEvent } from './processor';

/** Run several of these in parallel if needed: SKIP LOCKED keeps them from clashing. */
async function main() {
  const cfg = loadConfig();
  const pool = createPool(cfg.DATABASE_URL);
  let running = true;
  const stop = () => {
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  console.log('worker started');
  while (running) {
    try {
      const r = await processNextEvent(pool, (m) => console.log(m));
      if (r === 'empty') await new Promise((res) => setTimeout(res, 500));
    } catch (err) {
      console.error('worker loop error', err);
      await new Promise((res) => setTimeout(res, 2000));
    }
  }
  await pool.end();
  console.log('worker stopped');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

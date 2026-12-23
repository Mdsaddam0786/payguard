import { loadConfig } from '../src/config';
import { createPool } from '../src/db';
import { createGateway } from '../src/gateway';
import { reconcile } from '../src/reconcile';

/**
 * npm run reconcile                 -> last 24 hours, repairs lost captures
 * npm run reconcile -- 48 --no-repair
 * Schedule nightly (cron, Render cron job, GitHub Actions schedule).
 */
async function main() {
  const args = process.argv.slice(2);
  const hours = Number(args.find((a) => /^\d+$/.test(a)) ?? 24);
  const repair = !args.includes('--no-repair');
  const cfg = loadConfig();
  const pool = createPool(cfg.DATABASE_URL);
  const to = new Date();
  const from = new Date(to.getTime() - hours * 3600_000);

  const r = await reconcile(pool, createGateway(cfg), { from, to }, { repair });
  console.log(`run ${r.runId}: checked ${r.checked} gateway payments, ${r.mismatches.length} mismatches`);
  for (const m of r.mismatches) {
    console.log(`  ${m.kind}${m.repaired ? ' (repair queued)' : ''}: payment=${m.paymentId ?? '-'} order=${m.gatewayOrderId ?? '-'} ${JSON.stringify(m.details)}`);
  }
  await pool.end();
  process.exit(r.mismatches.some((m) => !m.repaired) ? 2 : 0); // non-zero so a cron job can alert
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

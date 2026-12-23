import { buildApp } from './app';
import { loadConfig } from './config';
import { createPool } from './db';
import { createGateway } from './gateway';

async function main() {
  const cfg = loadConfig();
  const pool = createPool(cfg.DATABASE_URL);
  const app = buildApp({ pool, gateway: createGateway(cfg), logger: { level: cfg.LOG_LEVEL }, metricsToken: cfg.METRICS_TOKEN });

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { Client, Pool } from 'pg';
import { migrate } from '../scripts/migrate';
import { buildApp } from '../src/app';
import { newApiKey, sha256 } from '../src/crypto';
import { MockGateway } from '../src/gateway/mock';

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
  await pool.query('TRUNCATE idempotency_keys, payments, merchants RESTART IDENTITY CASCADE');
  return pool;
}

export async function createMerchant(pool: Pool, name = 'test-merchant') {
  const apiKey = newApiKey();
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO merchants (name, api_key_hash) VALUES ($1, $2) RETURNING id',
    [name, sha256(apiKey)],
  );
  return { id: rows[0].id, apiKey };
}

export function testApp(pool: Pool) {
  const gateway = new MockGateway(process.env.MOCK_GATEWAY_SECRET!, 50);
  const app = buildApp({ pool, gateway, logger: false });
  return { app, gateway };
}

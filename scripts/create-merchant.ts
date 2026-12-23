import { Pool } from 'pg';
import { newApiKey, sha256 } from '../src/crypto';

/** npm run merchant:create -- "E-Commerce API" http://localhost:3000/webhooks/payguard */
async function main() {
  const [name = 'E-Commerce API', webhookUrl = null] = process.argv.slice(2);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const apiKey = newApiKey();
  const webhookSecret = `whsec_${newApiKey().slice(8)}`;
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO merchants (name, api_key_hash, webhook_url, webhook_secret) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, sha256(apiKey), webhookUrl, webhookSecret],
  );
  await pool.end();
  console.log(`merchant ${rows[0].id} created: ${name}`);
  console.log(`API key (shown once, save it in the client's .env): ${apiKey}`);
  console.log(`Webhook secret (for verifying PayGuard webhooks): ${webhookSecret}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

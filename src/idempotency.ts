import { Pool, PoolClient } from 'pg';

/** A request normally finishes in well under a second; 60s without completion means it crashed. */
export const STALE_AFTER_SECONDS = 60;

export type IdempotencyStart =
  | { kind: 'new' } // this request owns the key: do the work
  | { kind: 'replay'; code: number; body: unknown } // finished before: return the saved response
  | { kind: 'in_progress' } // another request with this key is still running: 409
  | { kind: 'mismatch' }; // same key, different request body: 422

/**
 * Claim an idempotency key. Race-safe because of the PRIMARY KEY
 * (merchant_id, key): of N concurrent inserts exactly one succeeds.
 * We never "SELECT first, then INSERT", which has a race window.
 */
export async function startIdempotent(
  pool: Pool,
  merchantId: string,
  key: string,
  requestHash: string,
  staleAfterSeconds = STALE_AFTER_SECONDS,
): Promise<IdempotencyStart> {
  const inserted = await pool.query(
    `INSERT INTO idempotency_keys (merchant_id, key, request_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (merchant_id, key) DO NOTHING
     RETURNING key`,
    [merchantId, key, requestHash],
  );
  if (inserted.rowCount === 1) return { kind: 'new' };

  // Crash recovery: a key stuck 'in_progress' for too long means its owner died
  // mid-request. Take it over atomically: the WHERE clause lets only one retry win.
  const takenOver = await pool.query(
    `UPDATE idempotency_keys SET created_at = now()
      WHERE merchant_id = $1 AND key = $2 AND request_hash = $3
        AND status = 'in_progress' AND created_at < now() - make_interval(secs => $4)
      RETURNING key`,
    [merchantId, key, requestHash, staleAfterSeconds],
  );
  if (takenOver.rowCount === 1) return { kind: 'new' };

  const { rows } = await pool.query<{
    request_hash: string;
    status: 'in_progress' | 'done';
    response_code: number | null;
    response_body: unknown;
  }>(
    `SELECT request_hash, status, response_code, response_body
       FROM idempotency_keys WHERE merchant_id = $1 AND key = $2`,
    [merchantId, key],
  );
  const row = rows[0];
  if (!row) return { kind: 'in_progress' }; // the owner just gave the key up; the client can retry
  if (row.request_hash !== requestHash) return { kind: 'mismatch' };
  if (row.status === 'in_progress') return { kind: 'in_progress' };
  return { kind: 'replay', code: row.response_code!, body: row.response_body };
}

/** Save the final response in the same transaction as the business write. */
export async function completeIdempotent(
  client: PoolClient,
  merchantId: string,
  key: string,
  code: number,
  body: unknown,
): Promise<void> {
  await client.query(
    `UPDATE idempotency_keys
        SET status = 'done', response_code = $3, response_body = $4, completed_at = now()
      WHERE merchant_id = $1 AND key = $2`,
    [merchantId, key, code, JSON.stringify(body)],
  );
}

/** The work failed before anything was saved: release the key so the client can retry. */
export async function releaseIdempotent(pool: Pool, merchantId: string, key: string): Promise<void> {
  await pool.query(`DELETE FROM idempotency_keys WHERE merchant_id = $1 AND key = $2 AND status = 'in_progress'`, [
    merchantId,
    key,
  ]);
}

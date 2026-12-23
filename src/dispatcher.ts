import { Pool } from 'pg';
import { signPayload } from './signing';

export const MAX_DELIVERY_ATTEMPTS = 8;
/** How long a claimed event is reserved for one dispatcher before another may retry it. */
export const LEASE_SECONDS = 60;
export const deliveryBackoffSeconds = (attempt: number) => Math.min(5 * 2 ** (attempt - 1), 3600) + Math.random();

type Claimed = {
  id: string;
  event_type: string;
  data: Record<string, unknown>;
  attempts: number;
  created_at: Date;
  webhook_url: string | null;
  webhook_secret: string | null;
};

export type DispatchDeps = {
  pool: Pool;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  log?: (msg: string) => void;
};

/**
 * Lease pattern: claim a batch in a SHORT transaction (SKIP LOCKED + push
 * next_attempt_at forward), commit, then make the HTTP calls with no DB locks
 * held. If this process dies mid-delivery, the lease expires and another
 * dispatcher retries: at-least-once delivery, so merchants must dedupe by event id.
 */
export async function deliverDue(deps: DispatchDeps, batchSize = 10): Promise<number> {
  const { pool, fetchImpl = fetch, timeoutMs = 10_000, log = () => {} } = deps;

  const { rows } = await pool.query<Claimed>(
    `WITH due AS (
       SELECT o.id FROM outbox o
        WHERE o.status = 'pending' AND o.next_attempt_at <= now()
        ORDER BY o.id
        FOR UPDATE SKIP LOCKED
        LIMIT $1
     )
     UPDATE outbox o SET next_attempt_at = now() + make_interval(secs => $2)
       FROM due, merchants m
      WHERE o.id = due.id AND m.id = o.merchant_id
     RETURNING o.id, o.event_type, o.data, o.attempts, o.created_at, m.webhook_url, m.webhook_secret`,
    [batchSize, LEASE_SECONDS],
  );

  await Promise.all(
    rows.map(async (ev) => {
      if (!ev.webhook_url || !ev.webhook_secret) {
        await pool.query(`UPDATE outbox SET status = 'skipped', last_error = 'merchant has no webhook_url' WHERE id = $1`, [ev.id]);
        return;
      }

      const body = JSON.stringify({ id: `evt_${ev.id}`, type: ev.event_type, created_at: ev.created_at, data: ev.data });
      const { timestamp, signature } = signPayload(ev.webhook_secret, body);
      let code: number | null = null;
      let error: string | null = null;
      try {
        const res = await fetchImpl(ev.webhook_url, {
          method: 'POST',
          body,
          headers: {
            'content-type': 'application/json',
            'x-payguard-event-id': `evt_${ev.id}`,
            'x-payguard-event-type': ev.event_type,
            'x-payguard-timestamp': timestamp,
            'x-payguard-signature': signature,
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        code = res.status;
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (err) {
        error = (err as Error).message;
      }

      if (!error) {
        await pool.query(
          `UPDATE outbox SET status = 'delivered', attempts = attempts + 1, last_status_code = $2, last_error = NULL, delivered_at = now() WHERE id = $1`,
          [ev.id, code],
        );
        log(`outbox ${ev.id} ${ev.event_type}: delivered (${code})`);
        return;
      }

      const attempts = ev.attempts + 1;
      const dead = attempts >= MAX_DELIVERY_ATTEMPTS;
      await pool.query(
        `UPDATE outbox SET attempts = $2, last_status_code = $3, last_error = $4, status = $5,
                next_attempt_at = now() + make_interval(secs => $6)
          WHERE id = $1`,
        [ev.id, attempts, code, error, dead ? 'dead' : 'pending', deliveryBackoffSeconds(attempts)],
      );
      log(`outbox ${ev.id} ${ev.event_type}: ${dead ? 'DEAD (moved to dead-letter)' : `retry #${attempts}`} (${error})`);
    }),
  );
  return rows.length;
}

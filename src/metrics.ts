import { Pool } from 'pg';

/** Prometheus text format, no extra dependency. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const INBOX_STATUSES = ['pending', 'processed', 'ignored', 'failed'];
const OUTBOX_STATUSES = ['pending', 'delivered', 'dead', 'skipped'];

const label = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

export class HttpMetrics {
  private requests = new Map<string, number>();
  private durations = new Map<string, { buckets: number[]; sum: number; count: number }>();

  observe(method: string, route: string, status: number, seconds: number) {
    const key = `method="${label(method)}",route="${label(route)}",status="${status}"`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    const rkey = `route="${label(route)}"`;
    let h = this.durations.get(rkey);
    if (!h) this.durations.set(rkey, (h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }));
    BUCKETS.forEach((b, i) => {
      if (seconds <= b) h!.buckets[i]++;
    });
    h.sum += seconds;
    h.count++;
  }

  render(): string {
    const out = [
      '# HELP payguard_http_requests_total HTTP requests handled',
      '# TYPE payguard_http_requests_total counter',
      ...[...this.requests].map(([k, v]) => `payguard_http_requests_total{${k}} ${v}`),
      '# HELP payguard_http_request_duration_seconds HTTP request latency',
      '# TYPE payguard_http_request_duration_seconds histogram',
    ];
    for (const [k, h] of this.durations) {
      BUCKETS.forEach((b, i) => out.push(`payguard_http_request_duration_seconds_bucket{${k},le="${b}"} ${h.buckets[i]}`));
      out.push(`payguard_http_request_duration_seconds_bucket{${k},le="+Inf"} ${h.count}`);
      out.push(`payguard_http_request_duration_seconds_sum{${k}} ${h.sum.toFixed(6)}`);
      out.push(`payguard_http_request_duration_seconds_count{${k}} ${h.count}`);
    }
    return out.join('\n');
  }
}

/** Queue health read from the database, so it is correct across any number of API/worker processes. */
export async function queueMetrics(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ t: string; status: string; n: number; attempts: number }>(
    `SELECT 'inbox' AS t, status, count(*)::int AS n, coalesce(sum(attempts), 0)::int AS attempts FROM inbox_events GROUP BY status
     UNION ALL
     SELECT 'outbox', status, count(*)::int, coalesce(sum(attempts), 0)::int FROM outbox GROUP BY status`,
  );
  const lag = await pool.query<{ s: number }>(
    `SELECT coalesce(extract(epoch FROM now() - min(received_at)), 0)::float AS s FROM inbox_events WHERE status = 'pending'`,
  );
  const get = (t: string, s: string) => rows.find((r) => r.t === t && r.status === s);
  const sum = (t: string) => rows.filter((r) => r.t === t).reduce((a, r) => a + r.attempts, 0);
  const deliveredCount = get('outbox', 'delivered')?.n ?? 0;

  return [
    '# HELP payguard_inbox_events Gateway events in the inbox, by status',
    '# TYPE payguard_inbox_events gauge',
    ...INBOX_STATUSES.map((s) => `payguard_inbox_events{status="${s}"} ${get('inbox', s)?.n ?? 0}`),
    '# HELP payguard_inbox_retries Failed processing attempts across all inbox events',
    '# TYPE payguard_inbox_retries gauge',
    `payguard_inbox_retries ${sum('inbox')}`,
    '# HELP payguard_inbox_oldest_pending_seconds Age of the oldest unprocessed event (worker lag)',
    '# TYPE payguard_inbox_oldest_pending_seconds gauge',
    `payguard_inbox_oldest_pending_seconds ${Number(lag.rows[0].s).toFixed(3)}`,
    '# HELP payguard_outbox_events Merchant notifications, by status',
    '# TYPE payguard_outbox_events gauge',
    ...OUTBOX_STATUSES.map((s) => `payguard_outbox_events{status="${s}"} ${get('outbox', s)?.n ?? 0}`),
    '# HELP payguard_outbox_dead_letter Notifications that gave up after max attempts (replayable)',
    '# TYPE payguard_outbox_dead_letter gauge',
    `payguard_outbox_dead_letter ${get('outbox', 'dead')?.n ?? 0}`,
    '# HELP payguard_outbox_delivery_retries Delivery attempts beyond the first successful one',
    '# TYPE payguard_outbox_delivery_retries gauge',
    `payguard_outbox_delivery_retries ${Math.max(0, sum('outbox') - deliveredCount)}`,
  ].join('\n');
}

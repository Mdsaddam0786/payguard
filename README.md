# PayGuard

Payment reliability engine for Node.js apps: **no double charges, no lost webhooks, no mismatched records.**
Works with Razorpay (test mode) and a built-in mock gateway for tests and load tests.

> Status: **Week 4 of 4**: idempotent payments and refunds, deduplicated webhook inbox, payment state machine, double-entry ledger, transactional outbox with signed merchant webhooks, reconciliation, metrics, and **measured load and chaos results** (below). See [PLAN.md](PLAN.md).

## Architecture (so far)

```
client ──POST /v1/payments, /v1/refunds [Idempotency-Key]──► API ──► gateway (Razorpay test / mock)
gateway ──webhook──► /webhooks/:gateway ── HMAC on raw body ──► inbox_events (UNIQUE event id) ──► 200
worker  ── SKIP LOCKED, one event per transaction ──► state machine ──► payments + ledger_entries + outbox (same txn)
worker  ── lease outbox rows ──► signed POST to merchant webhook_url ──► retry with backoff ──► dead-letter
reconcile (cron) ── gateway payment list vs our rows ──► report mismatches, repair lost captures via the inbox
```

## Run locally

```bash
cp .env.example .env          # Razorpay TEST keys only, or keep GATEWAY=mock
docker compose up -d          # Postgres on :5434, Redis on :6380
npm install
npm run migrate
npm run merchant:create -- "E-Commerce API"   # prints an API key once
npm run dev                   # API on http://localhost:4000
npm run worker                # inbox events + merchant webhook delivery (run 1 or more)
npm run reconcile             # compare the last 24h with the gateway (schedule nightly)
npm test                      # uses a separate payguard_test database
npm run load                  # load + chaos tests on real processes (~4 min), writes load/RESULTS.md
```

## API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/v1/payments` | `Authorization: Bearer <api key>` + `Idempotency-Key`. Body: `{ amount (paise), currency, merchant_order_ref }` |
| `POST` | `/v1/payments/:id/verify` | Body: `{ gateway_payment_id, signature }`. HMAC-SHA256 of `order_id\|payment_id`, constant-time compare |
| `GET` | `/v1/payments/:id` | Only the owning merchant can read it |
| `POST` | `/v1/refunds` | `Idempotency-Key` required. Body: `{ payment_id, amount }`. Never more than the captured amount |
| `POST` | `/webhooks/:gateway` | Gateway webhooks (Razorpay format). Signature checked on the raw body |
| `PUT` | `/v1/merchant/webhook` | Body: `{ url }`. Sets where PayGuard sends events; the signing secret is returned once |
| `GET` | `/v1/events?status=dead` | Merchant notifications and their delivery status (dead-letter queue) |
| `POST` | `/v1/events/:id/replay` | Re-send an event, e.g. after the merchant fixed their endpoint |
| `GET` | `/health` | Database check |
| `GET` | `/metrics` | Prometheus format: HTTP counts and latency, inbox/outbox by status, retries, dead-letter size, worker lag. Bearer-protected if `METRICS_TOKEN` is set |

### Idempotency rules
| Situation | Response |
|---|---|
| New key | Work is done once, response saved |
| Same key, same body | Saved response replayed (`Idempotent-Replayed: true`), no second gateway call |
| Same key, different body | `422` |
| Same key, first request still running | `409`, client retries later |
| Same key stuck `in_progress` for 60s+ (owner crashed) | One retry takes it over atomically |

### Payment state machine
`created → authorized → captured` · `created/authorized → failed` · `failed → authorized/captured` (customer retried) · `captured → partially_refunded → refunded` (refund events).
Late or duplicate events (e.g. `authorized` after `captured`) are recorded as `ignored`, never applied.

### Merchant webhooks
Every delivery carries `X-PayGuard-Event-Id`, `X-PayGuard-Timestamp` and `X-PayGuard-Signature: v1=HMAC_SHA256(secret, "<timestamp>.<raw body>")`.
Delivery is **at least once**, so merchants dedupe by event id. Verify with the exported helper:

```ts
import { verifyPayGuardWebhook } from 'payguard/signing';
const result = verifyPayGuardWebhook(rawBody, req.headers, process.env.PAYGUARD_WEBHOOK_SECRET!);
if (!result.ok) return res.status(400).send(result.reason); // bad_signature | timestamp_out_of_tolerance | missing_headers
```

Retries: 5s, 10s, 20s… up to 1h, 8 attempts, then `dead` (replayable).

## What the tests prove (44 tests, Vitest + real Postgres)
- 20 concurrent payment requests with one key → **1 gateway call, 1 payment**
- The same webhook delivered **50 times concurrently** → stored once, applied once, 2 ledger rows
- `captured` arriving before `authorized` → still ends `captured`
- An event for an order not saved yet → retried with backoff, then applied
- **4 workers in parallel** over 10 events → each processed exactly once
- Two concurrent 60% refunds → exactly one succeeds, one gateway call
- The database rejects an unbalanced ledger transaction, and ledger rows can't be edited or deleted
- A status change and its merchant notification commit together; ignored events notify nobody
- A failing merchant endpoint is retried with backoff, then dead-lettered, then replayable
- **3 dispatchers in parallel** over 10 events → each delivered exactly once
- Tampered or replayed (old timestamp) merchant webhooks are rejected by the verifier
- A **lost capture webhook** is found by reconciliation and repaired through the normal pipeline, once, even if reconciliation runs twice

## Load and chaos test results

Measured with `npm run load` ([load/run.ts](load/run.ts)): the API and the worker run as **separate OS processes**, the script is the client, the fake merchant and the chaos monkey, and **every check is verified in the database**, not just from HTTP codes.
Machine: Intel i3-1005G1 laptop (4 logical cores, 8 GB RAM), Windows, Postgres 16 in Docker, 1 API process + 1 worker process (4 inbox loops). The gateway is the mock with **50 ms simulated latency**, because Razorpay test mode can't take this load. Full tables: [load/RESULTS.md](load/RESULTS.md). Ranges are from 5 runs.

| Scenario | Result |
|---|---|
| **Duplicate storm:** the same capture webhook 500x at once | Stored once, applied once, 2 ledger rows, 1 merchant notification. All 500 answered 200 in ~1.6 s |
| **Same idempotency key** from 100 concurrent clients | 1 payment, 1 gateway order, 1 payment id returned; the rest got 409 (in progress) or a replay |
| **1,000 payments at 100 req/s** | 0 errors. Latency p50 **73 ms** (incl. the 50 ms gateway), p95 99–185 ms, p99 143–318 ms (one outlier run: 2.1 s) |
| **1,000 capture webhooks at 200 req/s** | Intake p50 ~10 ms, p95 40–98 ms. All 1,000 captured, ledger balanced, 1,000 distinct merchant deliveries |
| **Worker SIGKILLed** after ~300 of 1,000 events, then restarted | **0 events lost, 0 applied twice**, 0 failed; backlog drained at ~120 events/s; ledger balanced |
| **Merchant endpoint down for 120 s** (200 notifications) | 0 delivered during the outage, 0 dead-lettered; all 200 delivered within 5–45 s of the endpoint coming back |

**What the numbers taught me**
- One inbox loop per worker gave ~60 events/s and 11 s of lag after 1,000 webhooks. Running 4 loops per process (safe because of `SKIP LOCKED`) cut the lag to ~3.7 s.
- After a worker crash mid-delivery, those notifications wait for the 60 s lease to expire, so the last merchant delivery can arrive ~1 minute late. That is the cost of "no locks held during HTTP calls"; a shorter lease (still above the 10 s HTTP timeout) would shrink it.
- Exponential backoff means recovery after an outage depends on where each event is in its schedule (5–45 s here): fewer wasted calls during the outage, slightly slower recovery.
- The 500-duplicate storm queues behind the API's 20 database connections (p95 ~1.5 s), but nothing is applied twice.
## Design decisions
- **Store-then-process webhooks:** verify, save, return 200. Processing happens in a worker, so slow logic never makes the gateway time out and redeliver.
- **Dedupe by a UNIQUE constraint** on `(gateway, gateway_event_id)` and on `(merchant_id, idempotency key)`: race-safe, unlike "check, then insert".
- **`FOR UPDATE SKIP LOCKED`** lets several workers share one inbox table without double-processing.
- **SAVEPOINT per event:** a failing event's partial writes are undone and it is rescheduled (exponential backoff + jitter, max 10 attempts). A crashed worker's whole transaction rolls back, so the event is simply picked up again.
- **Lock order payment → refund** everywhere, to avoid deadlocks.
- **Refunds in 3 steps** (reserve under a row lock → gateway call with no lock held → record), so no transaction stays open over the network.
- **Double-entry ledger enforced by the database:** a deferred constraint trigger checks every transaction balances at COMMIT; another trigger makes the table append-only.
- **Transactional outbox:** the merchant notification is a row written in the same transaction as the status change, so there is never "paid but merchant not told" or "told but rolled back".
- **Lease, then call:** the dispatcher claims rows in a short transaction and makes HTTP calls with no locks held; a crashed dispatcher's lease simply expires.
- **Signed timestamp** in merchant webhooks blocks replay of captured old deliveries.
- **Reconciliation repairs through the inbox,** not by editing rows directly: the fix goes through the same state machine, ledger and outbox, with a deterministic event id so it can't apply twice. Money disagreements (amount, captured-vs-failed) are reported, never auto-fixed.
- **Gateway call outside DB transactions, API keys stored as sha256, amounts in paise.**

## Known gaps (planned)
- Refund reconciliation (payments are reconciled; refunds are not yet compared with the gateway).
- Gateway fees are not yet modelled in the ledger.
- Webhook signing secrets can't be rotated yet.

## Roadmap
Next: deploy (API + worker on Render/Railway, Postgres on Neon), E-Commerce API as the first real client, demo video.
Later: refund reconciliation, secret rotation, gateway fees in the ledger, multi-gateway routing, Kafka for the inbox at higher volume.

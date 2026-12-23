# PayGuard

Payment reliability engine for Node.js apps: **no double charges, no lost webhooks, no mismatched records.**
Works with Razorpay (test mode) and a built-in mock gateway for tests and load tests.

> Status: **Week 1 of 4**: idempotent payment creation and checkout signature verification. See [PLAN.md](PLAN.md).

## Run locally

```bash
cp .env.example .env          # Razorpay TEST keys only, or keep GATEWAY=mock
docker compose up -d          # Postgres on :5434, Redis on :6380
npm install
npm run migrate
npm run merchant:create -- "E-Commerce API"   # prints an API key once
npm run dev                   # http://localhost:4000
npm test                      # uses a separate payguard_test database
```

## API (so far)

| Method | Path | Notes |
|---|---|---|
| `POST` | `/v1/payments` | Needs `Authorization: Bearer <api key>` and `Idempotency-Key`. Body: `{ amount (paise), currency, merchant_order_ref }` |
| `POST` | `/v1/payments/:id/verify` | Body: `{ gateway_payment_id, signature }`. Checks HMAC-SHA256 of `order_id|payment_id` in constant time |
| `GET` | `/v1/payments/:id` | Only the owning merchant can read it |
| `GET` | `/health` | Database check |

### Idempotency rules
| Situation | Response |
|---|---|
| New key | Work is done once, response saved |
| Same key, same body | Saved response replayed (`Idempotent-Replayed: true`), no second gateway call |
| Same key, different body | `422` |
| Same key, first request still running | `409`, client retries later |

Race safety comes from the `PRIMARY KEY (merchant_id, key)` on `idempotency_keys`, not from "check, then insert".
Tested: 20 concurrent requests with one key → **1 gateway call, 1 payment row**.

## Design decisions
- **Gateway call outside the DB transaction:** never hold a transaction (and its locks) open across a network call.
- **API keys stored as sha256 hashes:** a database leak doesn't leak working keys.
- **Amounts in paise (integers):** no floating-point money.
- **Gateway adapter interface:** Razorpay, mock, and later Stripe, behind one contract.

## Known gaps (planned)
- If saving fails *after* the gateway order is created, an orphan gateway order remains. Week 3 reconciliation finds these.
- A key stuck `in_progress` after a crash needs an expiry/recovery rule. Week 2.

## Roadmap
Week 2: webhook inbox, state machine, ledger · Week 3: outbox, merchant webhooks, E-Commerce integration, reconciliation · Week 4: k6 load and chaos tests, deploy, results.

# PayGuard: 4-week build plan

**Ek line mein:** Node.js apps ke liye ek open-source payment reliability engine. Guarantee: koi double charge nahi, koi webhook miss nahi, aur records hamesha gateway se match. Razorpay test mode pe chalega, aur load tests ke liye ek mock gateway hoga.

**Pehla client day one se:** tumhara E-Commerce REST API. Uska checkout PayGuard ko call karega, aur order paid, failed ya refunded hone par PayGuard use signed webhook bhejega.

**Time budget:** weekdays pe roz 2–3 ghante, weekend pe 5–6 ghante (tumhari full-time job bhi hai). Har week ke end mein kuch working, tested aur pushed hona chahiye.

---

## Architecture

```
 E-Commerce API ──(1) POST /v1/payments  [Idempotency-Key]──►  PayGuard API ──► Razorpay (test) / Mock gateway
       ▲                                                            │
       │                                                            ▼
       │                                               PostgreSQL: payments, idempotency_keys,
       │                                               inbox (gateway events), ledger, outbox
       │                                                            ▲
       │                    Razorpay ──(2) webhook──► /webhooks/razorpay  (HMAC check → store → 200)
       │                                                            │
       │                                                 Worker: inbox → state machine → ledger
       │                                                            │   (ek hi DB transaction, outbox row bhi likhta hai)
       │                                                            ▼
       └──────(3) signed merchant webhook ◄──────── Outbox dispatcher (SKIP LOCKED, backoff, DLQ, replay)

 Har raat: Reconciliation job ──► Razorpay ke records vs PayGuard ke records compare ──► mismatch report
```

**Stack:** TypeScript, Fastify (ya Express), PostgreSQL, Redis (locks aur rate limiting), Docker Compose, Vitest (Jest-style API) + Fastify inject, k6, pino logs, Prometheus metrics, GitHub Actions.
**Naye skills jo milenge, aur jo phir resume pe honestly likh sakte ho:** PostgreSQL, TypeScript-first backend, automated testing (Vitest), Docker Compose, observability.

### Core tables
| Table | Kaam | Key constraint |
|---|---|---|
| `merchants` | API key ka hash, webhook URL, webhook secret | unique API key hash |
| `idempotency_keys` | merchant_id, key, request_hash, status (in_progress / done), saved response | **UNIQUE (merchant_id, key)** |
| `payments` | amount, currency, status, gateway_order_id, merchant_order_ref | status sirf state machine se badlega |
| `inbox_events` | gateway ke raw webhook events | **UNIQUE (gateway, gateway_event_id)**: dedupe yahi hai |
| `ledger_accounts` / `ledger_entries` | double-entry: har movement = ek debit + ek credit | har transaction ka sum = 0 |
| `outbox` | merchant ko deliver karne wale events | status, attempts, next_attempt_at |
| `reconciliation_runs` / `mismatches` | raat wale comparison ke results | |

---

## Week 1: Foundation, payments, idempotency
**Goal:** payment safely create ho, chahe client kitni baar bhi retry kare.

- [ ] Repo setup: TypeScript, ESLint/Prettier, `.gitignore` (pehle commit se hi `.env` excluded), `.env.example`, Docker Compose (Postgres + Redis), SQL migrations, GitHub Actions jo tests chalaye.
- [ ] Merchant API keys: sirf hash store karo, `Authorization: Bearer` mein bhejo.
- [ ] **Gateway adapter interface:** `createOrder`, `verifyPayment`, `fetchPayment`. Do implementations: `RazorpayAdapter` (test mode) aur `MockGateway` (tests aur load tests ke liye).
- [ ] `POST /v1/payments` with `Idempotency-Key` header:
  - Nayi key: `in_progress` insert karo, gateway call karo, response save karo, `done` mark karo.
  - Same key + same body: saved response wapas do, gateway ko dobara call nahi.
  - Same key + alag body: **422**. Same key abhi in progress hai: **409**.
  - Race-safe hissa **UNIQUE constraint** hai, "pehle check karo, phir insert" wala logic nahi.
- [ ] `POST /v1/payments/:id/verify`: Razorpay checkout signature (`order_id|payment_id` ka HMAC SHA256), `crypto.timingSafeEqual` se compare.
- [ ] Tests: same key ke saath 20 parallel requests → exactly 1 gateway call aur 1 payment row.

**Done tab, jab:** concurrent duplicate-request test CI mein pass ho.
**Interview ke liye taiyaar karo:** SELECT pehle kyun nahi, unique constraint kyun? Request hash kyun compare karte ho? Timing-safe compare kyun? Idempotency keys kitne din rakhte ho?

---

## Week 2: Webhook inbox, state machine, ledger
**Goal:** har gateway event exactly ek baar process ho, aur sahi order mein.

- [ ] `/webhooks/razorpay`: **raw body** pe HMAC verify karo, `inbox_events` mein insert karo (duplicate aaye to kuch mat karo), aur **turant 200 return karo**. Request ke andar business logic nahi.
- [ ] Worker: unprocessed inbox events uthao (`FOR UPDATE SKIP LOCKED`) aur payment state machine pe apply karo:
  `created → authorized → captured` · `created/authorized → failed` · `captured → refunded / partially_refunded`
  Galat ya purane transitions (jaise `authorized` se pehle `captured` aa jaye) handle aur log karo, blindly apply mat karo.
- [ ] **Ledger:** har capture ya refund pe balanced double-entry rows likho, status change wale **usi transaction** mein.
- [ ] `POST /v1/refunds`: idempotent ho, aur captured amount se zyada refund na ho sake (payment pe row lock).
- [ ] Tests: same webhook 50 baar → 1 hi state change. Out-of-order events → sahi final state. Ledger hamesha balance.

**Done tab, jab:** duplicate aur out-of-order webhook wala test suite green ho.
**Interview ke liye taiyaar karo:** pehle store aur baad mein process kyun? Worker beech mein crash ho jaye to? Ek "balance" column se ledger better kyun hai? Kaunsa isolation level use kiya, aur kyun?

---

## Week 3: Outbox, merchant webhooks, E-Commerce integration, reconciliation
**Goal:** merchant ko reliably khabar mile, aur PayGuard ke records hamesha gateway se match karein.

- [ ] **Transactional outbox:** state change aur outbox row ek saath commit. Dispatcher `SKIP LOCKED` se poll kare, taaki multiple dispatchers safely chal sakein.
- [ ] Signed merchant webhooks (`X-PayGuard-Signature`), retries ke saath, exponential backoff + jitter. N baar fail ho jaye to event **dead-letter queue** mein jaye. `POST /v1/events/:id/replay` endpoint bhi.
- [ ] **E-Commerce API mein changes:**
  - Checkout PayGuard ko call kare, `Idempotency-Key = order id` ke saath.
  - Naya webhook receiver: signature verify kare, order ko idempotently paid mark kare, aur payment fail ho to **reserved stock release kare**.
- [ ] **Reconciliation job:** din ke payments gateway se fetch karo, amount aur status PayGuard ke records se compare karo, mismatches save karo.
- [ ] Chhota dashboard: payments list, failed deliveries + Replay button, latest reconciliation report.

**Done tab, jab:** end-to-end demo chale: order place → pay (Razorpay test) → webhook → ledger → E-Commerce mein order paid. Merchant endpoint band karo to events retry hon, aur wapas on hote hi deliver ho jayein.
**Interview ke liye taiyaar karo:** merchant ko seedha call karne ke bajaye outbox kyun? At-least-once vs exactly-once delivery. Merchant duplicates kaise handle karega? Reconciliation kya pakadta hai jo webhooks miss kar dete hain?

---

## Week 4: Prove karo, deploy karo, dikhao
**Goal:** aise numbers aur story jo sabse alag dikhe.

- [ ] **k6 load aur chaos tests.** Asli results note karo:
  1. Duplicate storm: 500 concurrent duplicate webhooks
  2. Same idempotency key, 100 concurrent clients se
  3. Steady rate pe 1,000 payments: p50 aur p95 latency
  4. Run ke beech worker kill karo, phir restart: koi event lost nahi
  5. Merchant endpoint 2 minute down: recovery ke baad sab deliver
- [ ] Observability: request IDs ke saath pino structured logs, `/metrics` endpoint (processed events, retries, DLQ size, latency).
- [ ] Deploy: API aur worker ke liye Render ya Railway, Postgres ke liye Neon, Redis ke liye Upstash. Secrets platform settings mein rakho, **git mein kabhi nahi**.
- [ ] **README:** problem, architecture diagram, kaise chalayein (`docker compose up`), design decisions section, **k6 results ki table**, "aage kya improve karunga" (Kafka, multi-gateway routing, PCI scope).
- [ ] 2 minute ka demo video aur ek blog post, jaise "How I made payment webhooks idempotent". LinkedIn pe share karo.
- [ ] Iske baad: project ko `facts.json` aur resume mein add karo, **sirf wahi numbers jo tumne sach mein measure kiye**.

**Done tab, jab:** live URL, green CI, asli numbers wala README, aur video ready ho.

---

## Resume bullet template (week 4 ke baad sirf asli numbers bharo)
> **PayGuard: payment reliability engine** (TypeScript, PostgreSQL, Redis, Docker, k6)
> - Built idempotent payment APIs and a deduplicated webhook inbox over Razorpay; load-tested **[N] concurrent duplicate webhooks with 0 double charges** (p95 **[X] ms**).
> - Implemented a transactional outbox with retries, a dead-letter queue and replay, a double-entry ledger, and nightly reconciliation; integrated it as the payment layer of my E-Commerce API.

(Resume English mein hi rehna chahiye, isliye ye bullets English mein hain.)

## Rules
- `.env`, keys, ya IIFA ka koi bhi code ya data kabhi commit mat karna. Sirf Razorpay **test** keys use karo.
- Chhote aur frequent commits, clear messages ke saath. Commit history bhi tumhare portfolio ka hissa hai.
- Agar peeche reh jao, to pehle dashboard aur refunds cut karo. Tests aur load-test numbers kabhi cut mat karna.

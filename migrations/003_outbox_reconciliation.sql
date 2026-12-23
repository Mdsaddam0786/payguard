-- Week 3: transactional outbox (merchant webhooks) and reconciliation

-- Written in the SAME transaction as the payment/refund change it describes,
-- so "status changed" and "merchant will be told" can never disagree.
CREATE TABLE outbox (
  id                BIGSERIAL PRIMARY KEY,
  merchant_id       BIGINT NOT NULL REFERENCES merchants(id),
  event_type        TEXT NOT NULL,                 -- payment.captured, refund.processed, ...
  data              JSONB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','delivered','dead','skipped')),
  attempts          INT NOT NULL DEFAULT 0,
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error        TEXT,
  last_status_code  INT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at      TIMESTAMPTZ
);
CREATE INDEX outbox_due_idx ON outbox (next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX outbox_merchant_idx ON outbox (merchant_id, id DESC);

CREATE TABLE reconciliation_runs (
  id           BIGSERIAL PRIMARY KEY,
  gateway      TEXT NOT NULL,
  window_from  TIMESTAMPTZ NOT NULL,
  window_to    TIMESTAMPTZ NOT NULL,
  checked      INT NOT NULL DEFAULT 0,
  mismatches   INT NOT NULL DEFAULT 0,
  repaired     INT NOT NULL DEFAULT 0,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);

CREATE TABLE reconciliation_mismatches (
  id                  BIGSERIAL PRIMARY KEY,
  run_id              BIGINT NOT NULL REFERENCES reconciliation_runs(id),
  kind                TEXT NOT NULL,   -- missing_capture | status_mismatch | amount_mismatch | unknown_order | missing_at_gateway
  payment_id          BIGINT REFERENCES payments(id),
  gateway_order_id    TEXT,
  gateway_payment_id  TEXT,
  details             JSONB NOT NULL DEFAULT '{}',
  repaired            BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX recon_mismatch_run_idx ON reconciliation_mismatches (run_id);

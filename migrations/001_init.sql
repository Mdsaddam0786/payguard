-- Week 1: merchants, idempotency keys, payments

CREATE TABLE merchants (
  id              BIGSERIAL PRIMARY KEY,
  name            TEXT NOT NULL,
  api_key_hash    TEXT NOT NULL UNIQUE,          -- sha256 of the API key; the key itself is never stored
  webhook_url     TEXT,
  webhook_secret  TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  id                  BIGSERIAL PRIMARY KEY,
  merchant_id         BIGINT NOT NULL REFERENCES merchants(id),
  merchant_order_ref  TEXT NOT NULL,
  amount              BIGINT NOT NULL CHECK (amount > 0),   -- smallest unit (paise)
  currency            CHAR(3) NOT NULL DEFAULT 'INR',
  status              TEXT NOT NULL DEFAULT 'created'
                      CHECK (status IN ('created','authorized','captured','failed','refunded','partially_refunded')),
  gateway             TEXT NOT NULL,
  gateway_order_id    TEXT NOT NULL,
  gateway_payment_id  TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_order_id)
);
CREATE INDEX payments_merchant_idx ON payments (merchant_id, created_at DESC);

-- The UNIQUE constraint is what makes idempotency race-safe:
-- two concurrent requests with the same key cannot both insert.
CREATE TABLE idempotency_keys (
  merchant_id    BIGINT NOT NULL REFERENCES merchants(id),
  key            TEXT NOT NULL,
  request_hash   TEXT NOT NULL,                  -- sha256 of method + path + canonical body
  status         TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','done')),
  response_code  INT,
  response_body  JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at   TIMESTAMPTZ,
  PRIMARY KEY (merchant_id, key)
);

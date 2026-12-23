-- Week 2: webhook inbox, refunds, double-entry ledger

-- Every gateway webhook is stored here first, then processed by the worker.
-- UNIQUE (gateway, gateway_event_id) is the dedupe: a redelivered event can't be stored twice.
CREATE TABLE inbox_events (
  id                BIGSERIAL PRIMARY KEY,
  gateway           TEXT NOT NULL,
  gateway_event_id  TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  data              JSONB NOT NULL,              -- normalized event (type, ids, amount)
  payload           JSONB NOT NULL,              -- raw gateway payload, kept for audit/debugging
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','processed','ignored','failed')),
  attempts          INT NOT NULL DEFAULT 0,
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error        TEXT,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at      TIMESTAMPTZ,
  UNIQUE (gateway, gateway_event_id)
);
CREATE INDEX inbox_pending_idx ON inbox_events (next_attempt_at, id) WHERE status = 'pending';

CREATE TABLE refunds (
  id                 BIGSERIAL PRIMARY KEY,
  payment_id         BIGINT NOT NULL REFERENCES payments(id),
  merchant_id        BIGINT NOT NULL REFERENCES merchants(id),
  amount             BIGINT NOT NULL CHECK (amount > 0),
  -- pending: amount reserved, gateway not called yet · processing: gateway accepted
  -- processed: gateway confirmed by webhook · failed: reservation released
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','processed','failed')),
  gateway_refund_id  TEXT UNIQUE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX refunds_payment_idx ON refunds (payment_id);

-- Double-entry ledger: every money movement is a group of rows (one txn_id)
-- whose debits equal its credits. Append-only.
CREATE TABLE ledger_entries (
  id               BIGSERIAL PRIMARY KEY,
  txn_id           UUID NOT NULL,
  payment_id       BIGINT REFERENCES payments(id),
  refund_id        BIGINT REFERENCES refunds(id),
  source_event_id  BIGINT REFERENCES inbox_events(id),
  account          TEXT NOT NULL,                -- e.g. gateway:razorpay:receivable, merchant:1:payable
  debit            BIGINT NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit           BIGINT NOT NULL DEFAULT 0 CHECK (credit >= 0),
  description      TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((debit = 0) <> (credit = 0))            -- exactly one side per row
);
CREATE INDEX ledger_txn_idx ON ledger_entries (txn_id);
CREATE INDEX ledger_account_idx ON ledger_entries (account);

-- The database itself refuses an unbalanced transaction. DEFERRED = checked at COMMIT,
-- after all rows of the group are inserted.
CREATE FUNCTION ledger_check_balanced() RETURNS trigger AS $$
BEGIN
  IF (SELECT COALESCE(SUM(debit - credit), 0) FROM ledger_entries WHERE txn_id = NEW.txn_id) <> 0 THEN
    RAISE EXCEPTION 'unbalanced ledger transaction %', NEW.txn_id;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();

-- Append-only: mistakes are fixed with a reversing entry, never by editing history.
CREATE FUNCTION ledger_no_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only';
END $$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_no_mutation();

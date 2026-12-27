-- 收款事实、可信事件与幂等履约来源。
ALTER TABLE business_outbox ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE business_outbox ADD COLUMN IF NOT EXISTS payload_json jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE payment_events (
 event_key text PRIMARY KEY, attempt_id text NOT NULL REFERENCES payment_attempts(id),
 source text NOT NULL, verified boolean NOT NULL, safe_digest text NOT NULL, outcome text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now(),
 seen_count bigint NOT NULL DEFAULT 1
);

CREATE TABLE payment_transactions (
 id text PRIMARY KEY, order_id text NOT NULL, attempt_id text NOT NULL, environment text NOT NULL,
 merchant_ref text NOT NULL, trade_no text NOT NULL CHECK(trade_no<>''), amount_fen int NOT NULL,
 is_primary boolean NOT NULL, paid_at timestamptz NOT NULL, time_source text NOT NULL,
 confirmed_at timestamptz NOT NULL DEFAULT now(), evidence_key text NOT NULL UNIQUE REFERENCES payment_events(event_key),
 FOREIGN KEY(attempt_id,order_id) REFERENCES payment_attempts(id,order_id),
 FOREIGN KEY(order_id,environment,merchant_ref,amount_fen) REFERENCES billing_orders(id,environment,merchant_ref,amount_fen),
 UNIQUE(environment,merchant_ref,trade_no), UNIQUE(id,amount_fen)
);
CREATE UNIQUE INDEX one_primary_receipt ON payment_transactions(order_id) WHERE is_primary;
CREATE INDEX receipt_day ON payment_transactions(environment,merchant_ref,paid_at);
CREATE INDEX tx_order ON payment_transactions(order_id,confirmed_at DESC);

CREATE TABLE order_fulfillments (
 id text PRIMARY KEY, order_id text NOT NULL REFERENCES billing_orders(id),
 benefit_key text NOT NULL, period int NOT NULL DEFAULT 0, credits int NOT NULL CHECK(credits>=0),
 state text NOT NULL, ledger_id text UNIQUE REFERENCES team_credit_ledger(id),
 batch_id text UNIQUE REFERENCES team_credit_batches(id), subscription_id text REFERENCES subscriptions(id),
 next_run_at timestamptz, lease_until timestamptz, claim_version bigint NOT NULL DEFAULT 0,
 attempts int NOT NULL DEFAULT 0, safe_code text, UNIQUE(order_id,benefit_key,period)
);
CREATE INDEX fulfillment_due ON order_fulfillments(state,next_run_at);

CREATE TABLE credit_origins (
 batch_id text PRIMARY KEY REFERENCES team_credit_batches(id),
 fulfillment_id text REFERENCES order_fulfillments(id),
 parent_allocation_id text REFERENCES team_credit_allocations(id), operation_id text NOT NULL UNIQUE
);
CREATE INDEX origins_by_benefit ON credit_origins(fulfillment_id);
CREATE INDEX origins_by_deduct ON credit_origins(parent_allocation_id);

CREATE TABLE credit_events (
 operation_id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id),
 ledger_id text NOT NULL REFERENCES team_credit_ledger(id), beneficiary_id text REFERENCES users(id),
 delta_credits int NOT NULL, cause text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX credit_events_team ON credit_events(team_id,created_at DESC);

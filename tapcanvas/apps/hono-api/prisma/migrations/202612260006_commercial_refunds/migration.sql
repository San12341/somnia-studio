-- 整单原路退款、定向冻结与人工终态凭据。
CREATE TABLE billing_refunds (
 id text PRIMARY KEY, refund_no text NOT NULL UNIQUE, transaction_id text NOT NULL,
 amount_fen int NOT NULL CHECK(amount_fen>0), request_key text NOT NULL, reason text NOT NULL,
 state text NOT NULL CHECK(state IN ('REQUESTED','REJECTED','HELD','REFUND_SUBMITTING','REFUND_UNKNOWN','REFUNDED','REFUND_FAILED')),
 previous_id text REFERENCES billing_refunds(id), hold_key text UNIQUE, dispatch_id text UNIQUE,
 submitted_at timestamptz, confirmed_at timestamptz, evidence_ref text, checked_at timestamptz,
 shortfall_credits int NOT NULL DEFAULT 0 CHECK(shortfall_credits>=0), revision bigint NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(transaction_id,request_key),
 FOREIGN KEY(transaction_id,amount_fen) REFERENCES payment_transactions(id,amount_fen)
);
CREATE UNIQUE INDEX refund_exclusive ON billing_refunds(transaction_id)
 WHERE state IN ('REQUESTED','HELD','REFUND_SUBMITTING','REFUND_UNKNOWN','REFUNDED');
CREATE INDEX refund_watch ON billing_refunds(state,submitted_at);
CREATE TABLE refund_holds (
 refund_id text NOT NULL REFERENCES billing_refunds(id), batch_id text NOT NULL REFERENCES credit_origins(batch_id),
 credits int NOT NULL CHECK(credits>0), reserve_id text NOT NULL REFERENCES team_credit_ledger(id),
 settlement_id text REFERENCES team_credit_ledger(id), PRIMARY KEY(refund_id,batch_id)
);
CREATE INDEX refund_holds_batch ON refund_holds(batch_id);

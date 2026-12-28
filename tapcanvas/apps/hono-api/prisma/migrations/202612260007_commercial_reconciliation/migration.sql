-- 对账导入、运行、差异与结算证据；最小下架案件。
CREATE TABLE reconciliation_imports (
 id text PRIMARY KEY, merchant_ref text NOT NULL, business_day date NOT NULL, timezone text NOT NULL,
 digest text NOT NULL, rows_digest text NOT NULL, mapping_version text NOT NULL, column_map jsonb NOT NULL, totals jsonb NOT NULL,
 rows_json jsonb NOT NULL DEFAULT '[]'::jsonb, invalid_json jsonb NOT NULL DEFAULT '[]'::jsonb,
 environment text NOT NULL, state text NOT NULL, expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(merchant_ref,business_day,digest,mapping_version)
);
CREATE TABLE reconciliation_runs (
 id text PRIMARY KEY, merchant_ref text NOT NULL, mode text NOT NULL CHECK(mode IN ('QUERY','CSV')),
 import_id text REFERENCES reconciliation_imports(id), previous_id text REFERENCES reconciliation_runs(id),
 environment text NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, state text NOT NULL,
 totals jsonb NOT NULL, coverage jsonb NOT NULL, lease_until timestamptz, attempts int NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
 CHECK(ends_at>starts_at), CHECK((mode='CSV')=(import_id IS NOT NULL))
);
CREATE INDEX reconciliation_runs_due ON reconciliation_runs(state,created_at);
CREATE TABLE reconciliation_rows (
 run_id text NOT NULL REFERENCES reconciliation_runs(id), row_no bigint NOT NULL,
 out_trade_no text, trade_no text, amount_fen bigint, paid_at timestamptz, pay_type text,
 refund_fen bigint, refunded_at timestamptz, fee_fen bigint, status text NOT NULL, result text,
 PRIMARY KEY(run_id,row_no)
);
CREATE INDEX recon_match ON reconciliation_rows(run_id,trade_no,out_trade_no);
CREATE TABLE reconciliation_cases (
 id text PRIMARY KEY, case_key text NOT NULL UNIQUE, kind text NOT NULL, object_ref text NOT NULL,
 order_id text REFERENCES billing_orders(id), state text NOT NULL, delta_fen bigint, delta_credits bigint,
 evidence_ref text, revision bigint NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cases_open ON reconciliation_cases(state,updated_at);
CREATE TABLE reconciliation_findings (
 run_id text NOT NULL REFERENCES reconciliation_runs(id), case_id text NOT NULL REFERENCES reconciliation_cases(id),
 observed jsonb NOT NULL, PRIMARY KEY(run_id,case_id)
);
CREATE TABLE settlement_records (
 id text PRIMARY KEY, run_id text NOT NULL REFERENCES reconciliation_runs(id), merchant_ref text NOT NULL,
 batch_ref text NOT NULL, credited_at timestamptz NOT NULL, net_fen bigint NOT NULL, evidence_ref text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(merchant_ref,batch_ref)
);
CREATE TABLE moderation_cases (
 id text PRIMARY KEY, object_type text NOT NULL, object_id text NOT NULL, object_version text NOT NULL,
 state text NOT NULL, public_reason text, evidence_ref text, revision bigint NOT NULL DEFAULT 1,
 updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(object_type,object_id,object_version)
);

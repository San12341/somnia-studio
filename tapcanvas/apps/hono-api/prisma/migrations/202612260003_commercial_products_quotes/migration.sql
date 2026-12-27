-- 个人钱包、商品及锁价快照。
CREATE TABLE billing_wallets (
 buyer_id text PRIMARY KEY REFERENCES users(id), team_id text NOT NULL UNIQUE REFERENCES teams(id),
 UNIQUE(buyer_id,team_id)
);
CREATE TABLE billing_products (
 id text PRIMARY KEY, sku text NOT NULL, version int NOT NULL CHECK(version>0),
 kind text NOT NULL CHECK(kind IN ('PACK','MEMBER')), name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100),
 price_fen int NOT NULL CHECK(price_fen>0), base_credits int NOT NULL CHECK(base_credits>=0),
 bonus_credits int NOT NULL CHECK(bonus_credits>=0), benefits jsonb NOT NULL,
 terms text NOT NULL, sort_weight int NOT NULL DEFAULT 0, state text NOT NULL,
 start_at timestamptz, end_at timestamptz, UNIQUE(sku,version),
 CHECK(kind<>'PACK' OR base_credits>0), CHECK(end_at IS NULL OR end_at>start_at)
);
CREATE UNIQUE INDEX product_live ON billing_products(sku) WHERE state='LIVE';
CREATE TABLE pricing_versions (
 id text PRIMARY KEY, model_key text NOT NULL, spec_key text NOT NULL DEFAULT '',
 capability text NOT NULL, unit text NOT NULL, credits int NOT NULL CHECK(credits>=0),
 enabled boolean NOT NULL, state text NOT NULL, published_at timestamptz
);
CREATE UNIQUE INDEX price_current ON pricing_versions(model_key,spec_key,capability) WHERE state='LIVE';
CREATE TABLE task_quotes (
 id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id), buyer_id text NOT NULL REFERENCES users(id),
 price_id text NOT NULL REFERENCES pricing_versions(id), inputs_digest text NOT NULL, snapshot jsonb NOT NULL,
 max_credits int NOT NULL CHECK(max_credits>=0), expires_at timestamptz NOT NULL,
 logical_task_id text UNIQUE, state text NOT NULL
);
CREATE TABLE task_attempts (
 logical_task_id text NOT NULL REFERENCES task_quotes(logical_task_id), attempt_no int NOT NULL,
 trace_id text NOT NULL, pool_task_id text, account_ref text, status text NOT NULL,
 cost_micros bigint, error_code text, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(logical_task_id,attempt_no)
);
CREATE INDEX task_by_trace ON task_attempts(trace_id);
CREATE INDEX task_by_pool ON task_attempts(pool_task_id);

INSERT INTO pricing_versions(id,model_key,spec_key,capability,unit,credits,enabled,state,published_at)
 SELECT 'legacy-base:'||model_key,model_key,'','generation','request',cost,enabled=1,'LIVE',now() FROM model_credit_costs WHERE cost>=0;
INSERT INTO pricing_versions(id,model_key,spec_key,capability,unit,credits,enabled,state,published_at)
 SELECT 'legacy-spec:'||model_key||':'||spec_key,model_key,spec_key,'generation','request',cost,enabled=1,'LIVE',now() FROM model_credit_cost_specs WHERE cost>=0;

-- 先落单、锁日限额，再签出唯一支付尝试。
CREATE TABLE payment_daily_limits (
 environment text NOT NULL, merchant_ref text NOT NULL, business_day date NOT NULL,
 reserved_fen bigint NOT NULL DEFAULT 0 CHECK(reserved_fen>=0),
 received_fen bigint NOT NULL DEFAULT 0 CHECK(received_fen>=0),
 PRIMARY KEY(environment,merchant_ref,business_day)
);
CREATE TABLE billing_orders (
 id text PRIMARY KEY, order_no text NOT NULL UNIQUE, buyer_id text NOT NULL, wallet_team_id text NOT NULL,
 product_id text NOT NULL REFERENCES billing_products(id), snapshot jsonb NOT NULL,
 amount_fen int NOT NULL CHECK(amount_fen>0), currency text NOT NULL DEFAULT 'CNY' CHECK(currency='CNY'),
 environment text NOT NULL, merchant_ref text NOT NULL, config_scope text NOT NULL CHECK(config_scope='payment-zpay'),
 config_version bigint NOT NULL, pay_type text NOT NULL CHECK(pay_type IN ('alipay','wxpay')),
 pay_state text NOT NULL CHECK(pay_state IN ('PENDING','PAYING','EXPIRED','PAID')),
 fulfillment_state text NOT NULL DEFAULT 'NONE', refund_state text NOT NULL DEFAULT 'NONE',
 limit_day date NOT NULL, limit_state text NOT NULL, late_paid boolean NOT NULL DEFAULT false,
 request_key text NOT NULL, request_digest text NOT NULL, revision bigint NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 paid_at timestamptz, credited_at timestamptz, UNIQUE(buyer_id,request_key),
 FOREIGN KEY(buyer_id,wallet_team_id) REFERENCES billing_wallets(buyer_id,team_id),
 FOREIGN KEY(config_scope,config_version) REFERENCES setting_versions(scope,version),
 FOREIGN KEY(environment,merchant_ref,limit_day) REFERENCES payment_daily_limits(environment,merchant_ref,business_day),
 UNIQUE(id,environment,merchant_ref,amount_fen), CHECK(expires_at>created_at)
);
CREATE INDEX buyer_orders ON billing_orders(buyer_id,created_at DESC,id);
CREATE INDEX order_expiry ON billing_orders(pay_state,expires_at);
CREATE TABLE payment_attempts (
 id text PRIMARY KEY, order_id text NOT NULL REFERENCES billing_orders(id),
 out_trade_no varchar(32) NOT NULL UNIQUE CHECK(out_trade_no ~ '^[A-Za-z0-9]{1,32}$'),
 mode text NOT NULL CHECK(mode IN ('mapi','submit')), cid text,
 state text NOT NULL CHECK(state IN ('CREATED','DISPATCHING','PRESENTED','UNKNOWN','REJECTED','PAID')),
 expected_trade_no text, provider_o_id text, checkout_sealed bytea, checkout_expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz, next_run_at timestamptz,
 lease_until timestamptz, claim_version bigint NOT NULL DEFAULT 0, last_code text, UNIQUE(id,order_id)
);
CREATE UNIQUE INDEX one_open_attempt ON payment_attempts(order_id)
 WHERE state IN ('CREATED','DISPATCHING','PRESENTED','UNKNOWN');
CREATE INDEX attempt_due ON payment_attempts(next_run_at) WHERE next_run_at IS NOT NULL;


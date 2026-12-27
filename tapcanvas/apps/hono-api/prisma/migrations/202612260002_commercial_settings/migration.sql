-- 普通版本与强一致停收分开保存。
CREATE TABLE setting_secrets (
 id text PRIMARY KEY, scope text NOT NULL, field text NOT NULL, secret_version int NOT NULL,
 key_id text NOT NULL, algorithm text NOT NULL CHECK(algorithm='AES-256-GCM'),
 nonce bytea NOT NULL CHECK(octet_length(nonce)=12), ciphertext bytea NOT NULL,
 tag bytea NOT NULL CHECK(octet_length(tag)=16), mask text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz,
 UNIQUE(scope,field,secret_version), UNIQUE(key_id,nonce)
);
CREATE TABLE setting_versions (
 scope text NOT NULL, version bigint NOT NULL, base_revision bigint NOT NULL,
 schema_version int NOT NULL, values_json jsonb NOT NULL, secret_refs jsonb NOT NULL,
 status text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 published_at timestamptz, PRIMARY KEY(scope,version)
);
CREATE INDEX settings_published ON setting_versions(scope,published_at DESC);
CREATE TABLE system_settings (
 scope text PRIMARY KEY, active_version bigint, revision bigint NOT NULL DEFAULT 0,
 suspended boolean NOT NULL DEFAULT false, reason text, updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(scope,active_version) REFERENCES setting_versions(scope,version)
);
CREATE TABLE setting_tests (
 id text PRIMARY KEY, scope text NOT NULL, version bigint NOT NULL, kind text NOT NULL,
 outcome text NOT NULL, safe_result jsonb NOT NULL, checked_at timestamptz NOT NULL,
 FOREIGN KEY(scope,version) REFERENCES setting_versions(scope,version)
);
CREATE TABLE business_outbox (
 event_key text PRIMARY KEY, kind text NOT NULL, object_id text NOT NULL, state text NOT NULL,
 next_run_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz,
 claim_version bigint NOT NULL DEFAULT 0, attempts int NOT NULL DEFAULT 0, safe_code text
);
CREATE INDEX outbox_due ON business_outbox(state,next_run_at);

INSERT INTO system_settings(scope,suspended,reason) VALUES ('payment-global-stop',true,'尚未受控联验'),('payment-zpay-stop',true,'尚未受控联验');

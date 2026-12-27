-- Phase B：运营与风控治理增量（公告、分群站内信、门面审核、周期会员、奖励预算与号池探测）。
-- 说明：user_notifications 既有列均为 text ISO 时间；新列保持同一口径。

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_order_id text UNIQUE REFERENCES billing_orders(id),
 ADD COLUMN IF NOT EXISTS anchor_local text, ADD COLUMN IF NOT EXISTS grant_paused boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS reward_budgets (
 campaign_id text PRIMARY KEY, cap_credits bigint NOT NULL CHECK(cap_credits>=0),
 granted_credits bigint NOT NULL DEFAULT 0 CHECK(granted_credits BETWEEN 0 AND cap_credits)
);
CREATE TABLE IF NOT EXISTS reward_events (
 event_key text PRIMARY KEY, campaign_id text NOT NULL REFERENCES reward_budgets(campaign_id),
 beneficiary_id text NOT NULL REFERENCES users(id), invitee_id text NOT NULL REFERENCES users(id),
 kind text NOT NULL, credits int NOT NULL CHECK(credits>0), granted_at timestamptz NOT NULL,
 UNIQUE(campaign_id,beneficiary_id,invitee_id,kind)
);

CREATE TABLE IF NOT EXISTS announcements (
 id text NOT NULL, version int NOT NULL, position_key text NOT NULL, audience text NOT NULL,
 title text NOT NULL, source_format text NOT NULL, source_body text NOT NULL, clean_html text NOT NULL,
 button jsonb, start_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
 priority int NOT NULL, sort_weight int NOT NULL DEFAULT 0, dismiss_policy text NOT NULL, notice_version int NOT NULL DEFAULT 1,
 state text NOT NULL, published_at timestamptz, offline_at timestamptz,
 PRIMARY KEY(id,version), CHECK(end_at>start_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS announcement_current ON announcements(id) WHERE state='PUBLISHED';
CREATE INDEX IF NOT EXISTS announcement_window ON announcements(position_key,state,start_at,end_at);
CREATE TABLE IF NOT EXISTS announcement_dismissals (
 user_id text NOT NULL REFERENCES users(id), announcement_id text NOT NULL, notice_version int NOT NULL,
 dismissed_at timestamptz NOT NULL, until_at timestamptz, PRIMARY KEY(user_id,announcement_id,notice_version)
);
CREATE TABLE IF NOT EXISTS announcement_events (
 event_id text PRIMARY KEY, announcement_id text NOT NULL, version int NOT NULL, kind text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(announcement_id,version) REFERENCES announcements(id,version)
);
CREATE INDEX IF NOT EXISTS announcement_events_rollup ON announcement_events(announcement_id,version,kind);

CREATE TABLE IF NOT EXISTS notification_preferences (
 user_id text PRIMARY KEY REFERENCES users(id), promo_enabled boolean NOT NULL DEFAULT true,
 quiet_start time, quiet_end time, timezone text NOT NULL DEFAULT 'Asia/Shanghai'
);
CREATE TABLE IF NOT EXISTS notification_templates (
 template_key text NOT NULL, version int NOT NULL, type text NOT NULL, title text NOT NULL, body text NOT NULL,
 action_url text, variables jsonb NOT NULL DEFAULT '[]'::jsonb, enabled boolean NOT NULL,
 PRIMARY KEY(template_key,version)
);
CREATE TABLE IF NOT EXISTS notification_campaigns (
 id text PRIMARY KEY, request_key text UNIQUE, event_key text UNIQUE, template_snapshot jsonb NOT NULL,
 audience jsonb NOT NULL, snapshot_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 scheduled_at timestamptz, status text NOT NULL, execution_version bigint NOT NULL DEFAULT 0,
 stop_reason text, created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS campaign_due ON notification_campaigns(status,scheduled_at);
ALTER TABLE user_notifications ADD COLUMN IF NOT EXISTS campaign_id text REFERENCES notification_campaigns(id),
 ADD COLUMN IF NOT EXISTS revoked_at text, ADD COLUMN IF NOT EXISTS revocation_reason text;
CREATE UNIQUE INDEX IF NOT EXISTS inbox_once ON user_notifications(campaign_id,user_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS inbox_live ON user_notifications(user_id,created_at DESC) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS notification_recipients (
 campaign_id text NOT NULL REFERENCES notification_campaigns(id), user_id text NOT NULL, variables jsonb,
 status text NOT NULL, attempts int NOT NULL DEFAULT 0, next_run_at timestamptz, lease_until timestamptz,
 claim_version bigint NOT NULL DEFAULT 0, error_code text, notification_id text UNIQUE,
 delivered_at timestamptz, read_at timestamptz, revoked_at timestamptz,
 PRIMARY KEY(campaign_id,user_id), CHECK(read_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX IF NOT EXISTS recipient_due ON notification_recipients(campaign_id,status,next_run_at);
CREATE INDEX IF NOT EXISTS recipient_campaign_state ON notification_recipients(campaign_id,status);

CREATE TABLE IF NOT EXISTS showcase_versions (
 id text PRIMARY KEY, slot text NOT NULL, version int NOT NULL, content jsonb NOT NULL,
 start_at timestamptz NOT NULL, end_at timestamptz NOT NULL, state text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(slot,version), CHECK(end_at>start_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS showcase_live ON showcase_versions(slot) WHERE state='LIVE';
CREATE TABLE IF NOT EXISTS moderation_appeals (
 id text PRIMARY KEY, case_id text NOT NULL REFERENCES moderation_cases(id),
 author_id text NOT NULL REFERENCES users(id), body text NOT NULL, state text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS moderation_appeals_case ON moderation_appeals(case_id,created_at DESC);

CREATE TABLE IF NOT EXISTS pool_probes (
 id text PRIMARY KEY, node_ref text NOT NULL, account_ref text, model_key text NOT NULL,
 kind text NOT NULL, status text NOT NULL, duration_ms int, trace_id text NOT NULL,
 error_code text, checked_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS pool_window ON pool_probes(node_ref,model_key,checked_at DESC);
CREATE TABLE IF NOT EXISTS pool_incidents (
 id text PRIMARY KEY, fingerprint text NOT NULL, state text NOT NULL,
 first_seen_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL, muted_until timestamptz,
 revision bigint NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS incident_active ON pool_incidents(fingerprint) WHERE state<>'RESOLVED';

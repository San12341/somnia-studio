-- 先预检，绝不自动挑选或修改管理员。
DO $$ BEGIN
 IF (SELECT count(*) FROM users WHERE role='admin' AND disabled=0 AND guest=0 AND deleted_at IS NULL) <> 1 THEN
  RAISE EXCEPTION '需要部署侧核定唯一有效管理员';
 END IF;
END $$;
CREATE UNIQUE INDEX users_one_live_admin ON users ((1))
 WHERE role='admin' AND disabled=0 AND guest=0 AND deleted_at IS NULL;
CREATE TABLE admin_audit_logs (
 id text PRIMARY KEY, occurred_at timestamptz NOT NULL DEFAULT now(),
 admin_id text NOT NULL REFERENCES users(id), action text NOT NULL,
 object_type text NOT NULL, object_id text NOT NULL, before_safe jsonb, after_safe jsonb,
 reason text NOT NULL, result text NOT NULL, request_id text NOT NULL, trace_id text NOT NULL
);
CREATE INDEX audit_time ON admin_audit_logs(occurred_at DESC,id);
CREATE INDEX audit_entity ON admin_audit_logs(object_type,object_id,occurred_at DESC);
CREATE TABLE operation_keys (
 actor_id text NOT NULL, action text NOT NULL, request_key text NOT NULL,
 digest text NOT NULL, resource_id text NOT NULL, state text NOT NULL, response_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(actor_id,action,request_key)
);

import type { AppContext } from "../../types";
import { AppError } from "../../middleware/error";
import { execute, queryAll, queryOne, type SqlClient } from "../../db/db";
import { audit, confirm, fail, once, type Confirmation, type Tx } from "./security";

export type NotificationCampaignRow = {
	id: string; request_key: string | null; event_key: string | null; template_snapshot: TemplateSnapshot;
	audience: AudienceSpec; snapshot_at: string; expires_at: string; scheduled_at: string | null;
	status: string; execution_version: number; stop_reason: string | null; created_at: string; finished_at: string | null;
};
export type TemplateSnapshot = { key: string; version: number; type: string; title: string; body: string; actionUrl: string | null; variables: TemplateVariable[] };
export type TemplateVariable = { key: string; required?: boolean; label?: string };
export type AudienceRule =
	| { type: "all" }
	| { type: "ids"; ids?: string[]; emails?: string[] }
	| { type: "active7d" }
	| { type: "paid" }
	| { type: "lowBalance"; thresholdCredits: number };
export type AudienceSpec = { rules: AudienceRule[]; match: "all" | "any"; excludeUserIds: string[]; excludeEmails: string[] };

export type AudienceUser = { id: string; login: string; name: string | null; email: string | null };
export type AudienceResult = {
	users: AudienceUser[];
	stats: { unmatched: number; ambiguous: number; duplicates: number; excluded: number; noWallet: number; noPurchaseData: boolean };
};

export const TEMPLATE_TYPES = ["system", "promo", "benefit", "takedown", "account"] as const;

function safeActionUrl(raw: unknown): string | null {
	if (raw === null || raw === undefined || raw === "") return null;
	const value = String(raw).trim();
	if (value.startsWith("/") && !value.startsWith("//") && value.length <= 2048) return value;
	if (/^https:\/\//i.test(value) && value.length <= 2048) return value;
	fail("ACTION_URL_INVALID", "跳转链接仅允许站内路径或 HTTPS 地址");
}

export function normalizeTemplateVariables(raw: unknown): TemplateVariable[] {
	if (!Array.isArray(raw)) return [];
	return raw.map((item) => {
		if (typeof item === "string") return { key: item.trim(), required: true };
		const obj = (item || {}) as Record<string, unknown>;
		return { key: String(obj.key || "").trim(), required: obj.required !== false, label: obj.label ? String(obj.label).slice(0, 60) : undefined };
	}).filter((v, i, arr) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v.key) && arr.findIndex(x => x.key === v.key) === i);
}

export function extractTemplateVariables(text: string): string[] {
	const keys: string[] = [];
	for (const match of text.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g)) keys.push(match[1]);
	return [...new Set(keys)];
}

export function renderTemplateString(template: string, variables: Record<string, unknown>): { text: string; missing: string[] } {
	const missing = new Set<string>();
	const text = template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g, (_m, key: string) => {
		const value = variables[key];
		if (value === undefined || value === null || value === "") { missing.add(key); return ""; }
		return String(value).slice(0, 2000);
	});
	return { text, missing: [...missing] };
}

export function renderNotificationTemplate(snapshot: TemplateSnapshot, variables: Record<string, unknown>): { title: string; body: string; actionUrl: string | null; missing: string[] } {
	const title = renderTemplateString(snapshot.title, variables);
	const body = renderTemplateString(snapshot.body, variables);
	const url = snapshot.actionUrl ? renderTemplateString(snapshot.actionUrl, variables) : { text: "", missing: [] };
	const missing = [...new Set([...title.missing, ...body.missing, ...url.missing])];
	for (const key of extractTemplateVariables(snapshot.title + snapshot.body + (snapshot.actionUrl || ""))) {
		if (!snapshot.variables.some(v => v.key === key) && !missing.includes(key)) missing.push(key);
	}
	const actionUrl = url.text ? (() => {
		try { return safeActionUrl(url.text); } catch { return null; }
	})() : null;
	return { title: title.text.trim().slice(0, 120), body: body.text.trim().slice(0, 2000), actionUrl, missing };
}

export function validateTemplateInput(raw: Record<string, unknown>): { key: string; type: string; title: string; body: string; actionUrl: string | null; variables: TemplateVariable[]; enabled: boolean } {
	const key = String(raw.key || raw.templateKey || "").trim();
	if (!/^[a-z0-9_]{2,64}$/.test(key)) fail("TEMPLATE_KEY_INVALID", "模板标识须为小写字母数字下划线");
	const type = String(raw.type || "");
	if (!(TEMPLATE_TYPES as readonly string[]).includes(type)) fail("TEMPLATE_TYPE_INVALID", "模板类型无效");
	const title = String(raw.title || "").trim();
	const body = String(raw.body || "").trim();
	if (!title || title.length > 120 || !body || body.length > 2000) fail("TEMPLATE_CONTENT_INVALID", "模板标题或正文无效");
	const actionUrl = safeActionUrl(raw.actionUrl ?? raw.action_url);
	return { key, type, title, body, actionUrl, variables: normalizeTemplateVariables(raw.variables), enabled: raw.enabled !== false };
}

export function normalizeAudience(raw: unknown): AudienceSpec {
	const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const toRule = (item: unknown): AudienceRule | null => {
		const r = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
		const type = String(r.type || r.mode || "");
		if (type === "all") return { type: "all" };
		if (type === "ids" || type === "users") {
			const ids = Array.isArray(r.ids) ? r.ids.map(v => String(v).trim()).filter(Boolean) : Array.isArray(r.userIds) ? r.userIds.map(v => String(v).trim()).filter(Boolean) : [];
			const emails = Array.isArray(r.emails) ? r.emails.map(v => String(v).trim().toLowerCase()).filter(Boolean) : [];
			return { type: "ids", ids, emails };
		}
		if (type === "active7d" || type === "paid") return { type };
		if (type === "lowBalance" || type === "low_balance") {
			const thresholdCredits = Number(r.thresholdCredits ?? r.threshold ?? 20);
			if (!Number.isInteger(thresholdCredits) || thresholdCredits < 0 || thresholdCredits > 2_147_483_647) fail("AUDIENCE_THRESHOLD_INVALID", "余额阈值无效");
			return { type: "lowBalance", thresholdCredits };
		}
		if (type === "group") return null;
		fail("AUDIENCE_RULE_INVALID", "受众规则无效");
	};
	let rules: AudienceRule[] = [];
	const matchRaw = String(obj.match || "all");
	if (Array.isArray(obj.rules)) rules = obj.rules.map(toRule).filter(Boolean) as AudienceRule[];
	else if (Array.isArray(obj.conditions)) rules = obj.conditions.map(toRule).filter(Boolean) as AudienceRule[];
	else if (obj.mode) {
		if (obj.mode === "all") rules = [{ type: "all" }];
		else if (obj.mode === "ids" || obj.mode === "users") rules = [toRule({ type: "ids", userIds: obj.userIds, ids: obj.ids, emails: obj.emails })!];
		else rules = [toRule(obj)!];
	}
	if (!rules.length) fail("AUDIENCE_REQUIRED", "请选择发送人群");
	const excludeUserIds = Array.isArray(obj.excludeUserIds) ? obj.excludeUserIds.map(v => String(v).trim()).filter(Boolean) : [];
	const excludeEmails = Array.isArray(obj.excludeEmails) ? obj.excludeEmails.map(v => String(v).trim().toLowerCase()).filter(Boolean) : [];
	return { rules, match: matchRaw === "any" ? "any" : "all", excludeUserIds: [...new Set(excludeUserIds)], excludeEmails: [...new Set(excludeEmails)] };
}

function eligibleUsers(db: SqlClient): Promise<AudienceUser[]> {
	return queryAll<AudienceUser>(db, `SELECT id,login,name,email FROM users WHERE disabled=0 AND deleted_at IS NULL AND guest=0`);
}

export async function resolveAudience(db: SqlClient, raw: unknown, now: Date): Promise<AudienceResult> {
	const spec = normalizeAudience(raw);
	const nowIso = now.toISOString();
	const eligible = await eligibleUsers(db);
	const eligibleMap = new Map(eligible.map(u => [u.id, u]));
	const stats: AudienceResult["stats"] = { unmatched: 0, ambiguous: 0, duplicates: 0, excluded: 0, noWallet: 0, noPurchaseData: false };
	const sets: Set<string>[] = [];
	for (const rule of spec.rules) {
		if (rule.type === "all") { sets.push(new Set(eligible.map(u => u.id))); continue; }
		if (rule.type === "ids") {
			const ids = rule.ids || []; const emails = rule.emails || [];
			const uniqueIds = new Set(ids); stats.duplicates += ids.length - uniqueIds.size;
			const uniqueEmails = new Set(emails); stats.duplicates += emails.length - uniqueEmails.size;
			const out = new Set<string>();
			const byId = uniqueIds.size ? await queryAll<{ id: string }>(db, `SELECT id FROM users WHERE id = ANY(?::text[]) AND disabled=0 AND deleted_at IS NULL AND guest=0`, [`{${[...uniqueIds].filter(v => !v.includes(",") && !v.includes("{") && !v.includes("}")).join(",")}}`]) : [];
			const foundIds = new Set(byId.map(r => r.id));
			for (const id of uniqueIds) { if (foundIds.has(id)) out.add(id); else stats.unmatched += 1; }
			for (const email of uniqueEmails) {
				const rows = await queryAll<{ id: string }>(db, `SELECT id FROM users WHERE lower(email)=? AND disabled=0 AND deleted_at IS NULL AND guest=0`, [email]);
				if (rows.length === 1) out.add(rows[0].id);
				else if (rows.length > 1) stats.ambiguous += 1;
				else stats.unmatched += 1;
			}
			sets.push(out); continue;
		}
		if (rule.type === "active7d") {
			const since = new Date(now.getTime() - 168 * 3600_000).toISOString();
			const rows = await queryAll<{ user_id: string }>(db, `SELECT DISTINCT d.user_id FROM user_activity_days d JOIN users u ON u.id=d.user_id WHERE d.last_seen_at::timestamptz > ?::timestamptz AND u.disabled=0 AND u.deleted_at IS NULL AND u.guest=0`, [since]);
			sets.push(new Set(rows.map(r => r.user_id))); continue;
		}
		if (rule.type === "paid") {
			const rows = await queryAll<{ user_id: string }>(db, `
				SELECT DISTINCT o.buyer_id AS user_id FROM billing_orders o
				JOIN payment_transactions t ON t.order_id=o.id AND t.is_primary
				LEFT JOIN (SELECT transaction_id, SUM(amount_fen)::bigint AS refunded FROM billing_refunds WHERE state='REFUNDED' GROUP BY transaction_id) r ON r.transaction_id=t.id
				WHERE o.pay_state='PAID' AND t.amount_fen > COALESCE(r.refunded,0)
				  AND o.environment NOT IN ('simulation','mock','test')
				  AND EXISTS (SELECT 1 FROM users u WHERE u.id=o.buyer_id AND u.disabled=0 AND u.deleted_at IS NULL AND u.guest=0)`);
			sets.push(new Set(rows.map(r => r.user_id))); continue;
		}
		if (rule.type === "lowBalance") {
			const rows = await queryAll<{ user_id: string }>(db, `
				SELECT w.buyer_id AS user_id FROM billing_wallets w JOIN teams tm ON tm.id=w.team_id
				WHERE (tm.credits - tm.credits_frozen) >= 0 AND (tm.credits - tm.credits_frozen) < ?
				  AND EXISTS (SELECT 1 FROM users u WHERE u.id=w.buyer_id AND u.disabled=0 AND u.deleted_at IS NULL AND u.guest=0)`, [rule.thresholdCredits]);
			sets.push(new Set(rows.map(r => r.user_id)));
			const wallets = await queryAll<{ buyer_id: string }>(db, `SELECT buyer_id FROM billing_wallets`);
			const has = new Set(wallets.map(w => w.buyer_id));
			stats.noWallet = eligible.filter(u => !has.has(u.id)).length;
			continue;
		}
	}
	let selected: Set<string>;
	if (spec.match === "any") selected = new Set(sets.flatMap(s => [...s]));
	else selected = sets.length ? new Set([...sets[0]].filter(id => sets.every(s => s.has(id)))) : new Set();
	for (const id of spec.excludeUserIds) if (selected.delete(id)) stats.excluded += 1;
	for (const email of spec.excludeEmails) {
		const matches = eligible.filter(u => (u.email || "").toLowerCase() === email);
		for (const u of matches) if (selected.delete(u.id)) stats.excluded += 1;
	}
	const users = [...selected].map(id => eligibleMap.get(id)).filter(Boolean) as AudienceUser[];
	users.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	return { users, stats };
}

export function campaignMetrics(c: { frozen: number; pending: number; stopped: number; skipped: number; failed: number; delivered: number; revokedUnread: number; read: number }) {
	const D = c.delivered; const W = c.revokedUnread; const V = D - W; const R = c.read;
	const visibleUnread = Math.max(0, V - R);
	const rate = (num: number, den: number) => den > 0 ? Math.round((num / den) * 10000) / 10000 : null;
	return {
		frozen: c.frozen, pending: c.pending, stopped: c.stopped, skipped: c.skipped, failed: c.failed,
		delivered: D, revokedUnread: W, effectiveDelivered: V, read: R, visibleUnread,
		readRate: rate(R, V), historicalReadRate: rate(R, D),
		conserved: c.frozen === c.pending + c.stopped + c.skipped + c.failed + D,
	};
}

export async function createNotificationTemplate(c: AppContext, raw: Record<string, unknown>) {
	const input = validateTemplateInput(raw);
	return c.env.DB.$transaction(async tx => once(tx, c, "notification.template.create", input, async () => {
		const next = (await queryOne<{ n: number }>(tx, `SELECT COALESCE(MAX(version),0)+1 AS n FROM notification_templates WHERE template_key=?`, [input.key]))!.n;
		await execute(tx, `INSERT INTO notification_templates(template_key,version,type,title,body,action_url,variables,enabled) VALUES(?,?,?,?,?,?,?::jsonb,?)`, [input.key, next, input.type, input.title, input.body, input.actionUrl, JSON.stringify(input.variables), input.enabled]);
		await audit(tx, c, "notification.template.create", input.key, "新建消息模板版本", null, { version: next, type: input.type });
		return { key: input.key, version: next, enabled: input.enabled };
	}));
}

export async function listTemplates(c: AppContext) {
	const rows = await queryAll<{ template_key: string; version: number; type: string; title: string; body: string; action_url: string | null; variables: TemplateVariable[]; enabled: boolean }>(c.env.DB, `SELECT DISTINCT ON (template_key) template_key,version,type,title,body,action_url,variables,enabled FROM notification_templates ORDER BY template_key,version DESC`);
	return rows.map(r => ({ key: r.template_key, version: r.version, type: r.type, title: r.title, body: r.body, actionUrl: r.action_url, variables: r.variables, enabled: r.enabled }));
}

export async function templatePreview(c: AppContext, key: string, raw: Record<string, unknown>) {
	const version = raw.version ? Number(raw.version) : null;
	const row = await queryOne<{ template_key: string; version: number; type: string; title: string; body: string; action_url: string | null; variables: TemplateVariable[]; enabled: boolean }>(c.env.DB, `SELECT * FROM notification_templates WHERE template_key=? ${version ? "AND version=?" : ""} ORDER BY version DESC LIMIT 1`, version ? [key, version] : [key]);
	if (!row) fail("TEMPLATE_NOT_FOUND", "模板不存在", 404);
	const variables = (raw.variables && typeof raw.variables === "object" ? raw.variables : {}) as Record<string, unknown>;
	const rendered = renderNotificationTemplate({ key: row.template_key, version: row.version, type: row.type, title: row.title, body: row.body, actionUrl: row.action_url, variables: row.variables || [] }, variables);
	return { key: row.template_key, version: row.version, type: row.type, rendered, variablesSchema: row.variables, missing: rendered.missing };
}

export async function previewCampaign(c: AppContext, raw: Record<string, unknown>) {
	const key = String(raw.templateKey || raw.key || "");
	const version = Number(raw.templateVersion || raw.version || 0);
	const row = await queryOne<{ template_key: string; version: number; type: string; title: string; body: string; action_url: string | null; variables: TemplateVariable[]; enabled: boolean }>(c.env.DB, `SELECT * FROM notification_templates WHERE template_key=? AND version=?`, [key, version]);
	if (!row) fail("TEMPLATE_NOT_FOUND", "模板版本不存在", 404);
	if (!row.enabled) fail("TEMPLATE_DISABLED", "模板已停用", 409);
	const snapshot: TemplateSnapshot = { key: row.template_key, version: row.version, type: row.type, title: row.title, body: row.body, actionUrl: row.action_url, variables: row.variables || [] };
	const variables = (raw.variables && typeof raw.variables === "object" ? raw.variables : {}) as Record<string, unknown>;
	const rendered = renderNotificationTemplate(snapshot, variables);
	if (rendered.missing.length) fail("TEMPLATE_VARIABLES_MISSING", `缺少模板变量：${rendered.missing.join("、")}`);
	const now = new Date();
	const audience = normalizeAudience(raw.audience);
	const exclusions = Array.isArray(raw.exclusions) ? raw.exclusions : [];
	const combined: AudienceSpec = { ...audience, excludeUserIds: [...new Set([...audience.excludeUserIds, ...exclusions.map(v => String(v).trim()).filter(Boolean)])] };
	const resolved = await resolveAudience(c.env.DB, combined, now);
	const scheduledAt = raw.scheduledAt ? new Date(String(raw.scheduledAt)) : null;
	if (scheduledAt && !Number.isFinite(scheduledAt.getTime())) fail("SCHEDULE_INVALID", "计划发送时间无效");
	const id = crypto.randomUUID();
	const expiresAt = new Date(now.getTime() + 15 * 60_000).toISOString();
	return c.env.DB.$transaction(async tx => {
		await execute(tx, `INSERT INTO notification_campaigns(id,request_key,event_key,template_snapshot,audience,snapshot_at,expires_at,scheduled_at,status,execution_version) VALUES(?,NULL,NULL,?::jsonb,?::jsonb,?::timestamptz,?::timestamptz,?::timestamptz,'PREVIEW',0)`, [id, JSON.stringify(snapshot), JSON.stringify(combined), now.toISOString(), expiresAt, scheduledAt?.toISOString() ?? null]);
		for (const user of resolved.users) {
			await execute(tx, `INSERT INTO notification_recipients(campaign_id,user_id,variables,status) VALUES(?,?,?::jsonb,'SNAPSHOT')`, [id, user.id, JSON.stringify({ userId: user.id, login: user.login, name: user.name || user.login })]);
		}
		return {
			snapshotId: id, recipientCount: resolved.users.length, skipped: resolved.stats,
			duplicates: resolved.stats.duplicates, unmatched: resolved.stats.unmatched, ambiguous: resolved.stats.ambiguous,
			noWallet: resolved.stats.noWallet, sample: resolved.users.slice(0, 5).map(u => ({ userId: u.id.slice(0, 6) + "***", email: u.email ? u.email.replace(/^(.).*@/, "$1***@") : null })),
			rendered, expiresAt, scheduledAt: scheduledAt?.toISOString() ?? null, audience: combined,
		};
	});
}

export async function confirmCampaign(c: AppContext, raw: Record<string, unknown>, confirmation: Confirmation) {
	const snapshotId = String(raw.snapshotId || raw.id || "");
	const requestKey = String(raw.requestKey || c.req.header("Idempotency-Key") || "").trim();
	if (!requestKey) fail("REQUEST_KEY_REQUIRED", "缺少请求幂等键");
	return c.env.DB.$transaction(async tx => once(tx, c, `notification.send:${snapshotId}`, { ...raw, requestKey }, async () => {
		const campaign = await queryOne<NotificationCampaignRow>(tx, `SELECT * FROM notification_campaigns WHERE id=? FOR UPDATE`, [snapshotId]);
		if (!campaign) fail("CAMPAIGN_NOT_FOUND", "发送快照不存在", 404);
		if (campaign.status !== "PREVIEW") fail("CAMPAIGN_STATE_CONFLICT", "快照已确认或已失效", 409);
		if (Date.parse(campaign.expires_at) <= Date.now()) fail("SNAPSHOT_EXPIRED", "受众快照已过期，请重新预览", 409);
		const count = await queryOne<{ n: number }>(tx, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=?`, [snapshotId]);
		confirm(c, "notification.send", snapshotId, 0, { snapshotId, targetCount: count?.n || 0 }, confirmation);
		const scheduledMs = campaign.scheduled_at ? Date.parse(campaign.scheduled_at) : Date.now();
		const state = scheduledMs > Date.now() ? "SCHEDULED" : "SENDING";
		await execute(tx, `UPDATE notification_campaigns SET status=?,request_key=?,execution_version=1 WHERE id=?`, [state, requestKey, snapshotId]);
		await execute(tx, `UPDATE notification_recipients SET status='PENDING',next_run_at=CASE WHEN ?='SCHEDULED' THEN ?::timestamptz ELSE now() END WHERE campaign_id=? AND status='SNAPSHOT'`, [state, campaign.scheduled_at, snapshotId]);
		await audit(tx, c, "notification.send", snapshotId, confirmation.reason, { status: "PREVIEW", recipientCount: count?.n || 0 }, { status: state, scheduledAt: campaign.scheduled_at });
		return { id: snapshotId, state, traceId: c.req.header("X-Trace-ID") || crypto.randomUUID() };
	}));
}

function localTimeParts(now: Date, timeZone: string): { hour: number; minute: number } {
	try {
		const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
		return { hour: Number(parts.find(p => p.type === "hour")?.value || 0), minute: Number(parts.find(p => p.type === "minute")?.value || 0) };
	} catch { return { hour: 12, minute: 0 }; }
}

function inQuietHours(now: Date, start: string, end: string, timeZone: string): boolean {
	const { hour, minute } = localTimeParts(now, timeZone);
	const toMin = (v: string) => { const [h, m] = v.split(":").map(Number); return h * 60 + (m || 0); };
	const cur = hour * 60 + minute; const s = toMin(start); const e = toMin(end);
	if (s === e) return false;
	return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

async function deliverBatch(env: Pick<AppContext, "env">, campaignId: string, batchSize = 200): Promise<{ scanned: number; delivered: number; skipped: number; failed: number }> {
	return env.env.DB.$transaction(async tx => {
		const campaign = await queryOne<NotificationCampaignRow>(tx, `SELECT * FROM notification_campaigns WHERE id=? FOR UPDATE`, [campaignId]);
		if (!campaign || campaign.status !== "SENDING") return { scanned: 0, delivered: 0, skipped: 0, failed: 0 };
		const version = Number(campaign.execution_version);
		const rows = await queryAll<{ user_id: string; variables: Record<string, unknown> | null; attempts: number }>(tx, `SELECT user_id,variables,attempts FROM notification_recipients WHERE campaign_id=? AND status='PENDING' AND (next_run_at IS NULL OR next_run_at <= now()) AND (lease_until IS NULL OR lease_until <= now()) ORDER BY user_id LIMIT ? FOR UPDATE SKIP LOCKED`, [campaignId, batchSize]);
		const now = new Date(); const nowIso = now.toISOString();
		const snapshot = campaign.template_snapshot;
		let delivered = 0; let skipped = 0; let failed = 0;
		for (const row of rows) {
			try {
				const user = await queryOne<{ id: string; disabled: number; deleted_at: string | null; guest: number }>(tx, `SELECT id,disabled,deleted_at,guest FROM users WHERE id=?`, [row.user_id]);
				if (!user || user.disabled || user.deleted_at || user.guest) {
					await execute(tx, `UPDATE notification_recipients SET status='SKIPPED',error_code='USER_UNAVAILABLE',lease_until=NULL WHERE campaign_id=? AND user_id=?`, [campaignId, row.user_id]);
					skipped += 1; continue;
				}
				if (snapshot.type === "promo" || snapshot.type === "account") {
					const pref = await queryOne<{ promo_enabled: boolean; quiet_start: string | null; quiet_end: string | null; timezone: string }>(tx, `SELECT promo_enabled,quiet_start,quiet_end,timezone FROM notification_preferences WHERE user_id=?`, [row.user_id]);
					if (pref && !pref.promo_enabled) {
						await execute(tx, `UPDATE notification_recipients SET status='SKIPPED',error_code='OPT_OUT',lease_until=NULL WHERE campaign_id=? AND user_id=?`, [campaignId, row.user_id]);
						skipped += 1; continue;
					}
					if (pref?.quiet_start && pref.quiet_end && inQuietHours(now, pref.quiet_start, pref.quiet_end, pref.timezone || "Asia/Shanghai")) {
						await execute(tx, `UPDATE notification_recipients SET status='SKIPPED',error_code='QUIET_HOURS',lease_until=NULL WHERE campaign_id=? AND user_id=?`, [campaignId, row.user_id]);
						skipped += 1; continue;
					}
				}
				const rendered = renderNotificationTemplate(snapshot, { ...(row.variables || {}) });
				if (rendered.missing.length || !rendered.title || !rendered.body) {
					await execute(tx, `UPDATE notification_recipients SET status='FAILED',error_code='TEMPLATE_RENDER_FAILED',lease_until=NULL WHERE campaign_id=? AND user_id=?`, [campaignId, row.user_id]);
					failed += 1; continue;
				}
				const notifId = crypto.randomUUID();
				await execute(tx, `INSERT INTO user_notifications(id,user_id,type,title,body,action_url,metadata_json,read_at,created_at,campaign_id) VALUES(?,?,?,?,?,?,?,NULL,?,?) ON CONFLICT(campaign_id,user_id) WHERE campaign_id IS NOT NULL DO NOTHING`, [notifId, row.user_id, snapshot.type, rendered.title, rendered.body, rendered.actionUrl, JSON.stringify({ campaignId, templateKey: snapshot.key, templateVersion: snapshot.version }), nowIso, campaignId]);
				const inserted = await queryOne<{ id: string }>(tx, `SELECT id FROM user_notifications WHERE campaign_id=? AND user_id=?`, [campaignId, row.user_id]);
				await execute(tx, `UPDATE notification_recipients SET status='DELIVERED',delivered_at=COALESCE(delivered_at,?),notification_id=?,lease_until=NULL,error_code=NULL WHERE campaign_id=? AND user_id=?`, [nowIso, inserted?.id || notifId, campaignId, row.user_id]);
				delivered += 1;
			} catch {
				await execute(tx, `UPDATE notification_recipients SET attempts=attempts+1,status=CASE WHEN attempts+1>=3 THEN 'FAILED' ELSE 'PENDING' END,next_run_at=now()+((attempts+1)*10 || ' seconds')::interval,error_code='DELIVERY_FAILED',lease_until=NULL WHERE campaign_id=? AND user_id=?`, [campaignId, row.user_id]);
				failed += 1;
			}
		}
		// 提交前比对执行版本：停发/撤回已提升版本时不继续入箱。
		const current = await queryOne<{ execution_version: number; status: string }>(tx, `SELECT execution_version,status FROM notification_campaigns WHERE id=? FOR UPDATE`, [campaignId]);
		if (!current || Number(current.execution_version) !== version || current.status !== "SENDING") {
			await execute(tx, `UPDATE notification_recipients SET status='STOPPED',error_code='STOPPED' WHERE campaign_id=? AND status='PENDING'`, [campaignId]);
			return { scanned: rows.length, delivered, skipped, failed };
		}
		const remaining = await queryOne<{ n: number }>(tx, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND status='PENDING'`, [campaignId]);
		if ((remaining?.n || 0) === 0) {
			const anyFailed = await queryOne<{ n: number }>(tx, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND status='FAILED'`, [campaignId]);
			await execute(tx, `UPDATE notification_campaigns SET status=?,finished_at=COALESCE(finished_at,?) WHERE id=?`, [(anyFailed?.n || 0) > 0 ? "PARTIAL_FAILED" : "COMPLETED", nowIso, campaignId]);
		}
		return { scanned: rows.length, delivered, skipped, failed };
	});
}

export async function processNotificationCampaigns(env: Pick<AppContext, "env">, options?: { limitCampaigns?: number; batchesPerCampaign?: number }): Promise<{ campaigns: number; delivered: number; skipped: number; failed: number }> {
	const nowIso = new Date().toISOString();
	await execute(env.env.DB, `UPDATE notification_campaigns SET status='SENDING' WHERE status='SCHEDULED' AND scheduled_at IS NOT NULL AND scheduled_at <= ?::timestamptz`, [nowIso]);
	const campaigns = await queryAll<{ id: string }>(env.env.DB, `SELECT id FROM notification_campaigns WHERE status='SENDING' ORDER BY created_at ASC,id ASC LIMIT ?`, [Math.max(1, options?.limitCampaigns ?? 5)]);
	let delivered = 0; let skipped = 0; let failed = 0;
	for (const campaign of campaigns) {
		for (let i = 0; i < (options?.batchesPerCampaign ?? 10); i += 1) {
			const result = await deliverBatch(env, campaign.id);
			delivered += result.delivered; skipped += result.skipped; failed += result.failed;
			if (result.scanned < 200) break;
		}
	}
	return { campaigns: campaigns.length, delivered, skipped, failed };
}

async function campaignForUpdate(tx: Tx, id: string): Promise<NotificationCampaignRow> {
	const row = await queryOne<NotificationCampaignRow>(tx, `SELECT * FROM notification_campaigns WHERE id=? FOR UPDATE`, [id]);
	if (!row) fail("CAMPAIGN_NOT_FOUND", "发送批次不存在", 404);
	return row;
}

export async function stopCampaign(c: AppContext, id: string, raw: Record<string, unknown>, confirmation: Confirmation) {
	return c.env.DB.$transaction(async tx => once(tx, c, `notification.stop:${id}`, raw, async () => {
		const campaign = await campaignForUpdate(tx, id);
		const expectedVersion = Number(raw.executionVersion ?? raw.execution_version ?? campaign.execution_version);
		if (expectedVersion !== Number(campaign.execution_version)) fail("EXECUTION_VERSION_CONFLICT", "执行版本已变化", 409);
		confirm(c, "notification.stop", id, Number(campaign.execution_version), { executionVersion: expectedVersion }, confirmation);
		await execute(tx, `UPDATE notification_campaigns SET status='STOPPED',execution_version=execution_version+1,stop_reason=?,finished_at=COALESCE(finished_at,now()) WHERE id=?`, [confirmation.reason, id]);
		await execute(tx, `UPDATE notification_recipients SET status='STOPPED',error_code='STOPPED',lease_until=NULL WHERE campaign_id=? AND status='PENDING'`, [id]);
		await audit(tx, c, "notification.stop", id, confirmation.reason, { status: campaign.status, executionVersion: campaign.execution_version }, { status: "STOPPED", executionVersion: Number(campaign.execution_version) + 1 });
		return { id, state: "STOPPED", executionVersion: Number(campaign.execution_version) + 1 };
	}));
}

export async function recallUnreadCampaign(c: AppContext, id: string, raw: Record<string, unknown>, confirmation: Confirmation) {
	return c.env.DB.$transaction(async tx => once(tx, c, `notification.recall:${id}`, raw, async () => {
		const campaign = await campaignForUpdate(tx, id);
		const expectedVersion = Number(raw.executionVersion ?? raw.execution_version ?? campaign.execution_version);
		if (expectedVersion !== Number(campaign.execution_version)) fail("EXECUTION_VERSION_CONFLICT", "执行版本已变化", 409);
		const pendingCount = await queryOne<{ n: number }>(tx, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND status IN ('PENDING','SNAPSHOT')`, [id]);
		confirm(c, "notification.recall", id, Number(campaign.execution_version), { executionVersion: expectedVersion, pendingCount: pendingCount?.n || 0 }, confirmation);
		const nowIso = new Date().toISOString();
		await execute(tx, `UPDATE notification_campaigns SET status='STOPPED',execution_version=execution_version+1,stop_reason=?,finished_at=COALESCE(finished_at,now()) WHERE id=?`, [confirmation.reason, id]);
		await execute(tx, `UPDATE notification_recipients SET status='STOPPED',error_code='STOPPED',lease_until=NULL WHERE campaign_id=? AND status='PENDING'`, [id]);
		await tx.$executeRawUnsafe(`UPDATE user_notifications SET revoked_at=?,revocation_reason=? WHERE campaign_id=? AND read_at IS NULL AND revoked_at IS NULL`, nowIso, confirmation.reason, id);
		const revoked = await queryOne<{ n: number }>(tx, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND revoked_at IS NULL AND read_at IS NULL AND delivered_at IS NOT NULL`, [id]);
		await execute(tx, `UPDATE notification_recipients SET revoked_at=? WHERE campaign_id=? AND revoked_at IS NULL AND read_at IS NULL AND delivered_at IS NOT NULL`, [nowIso, id]);
		await audit(tx, c, "notification.recall", id, confirmation.reason, { status: campaign.status }, { status: "STOPPED", revokedUnread: revoked?.n || 0 });
		return { id, state: "STOPPED", stopped: pendingCount?.n || 0, revokedUnread: revoked?.n || 0 };
	}));
}

export async function retryFailedCampaign(c: AppContext, id: string, raw: Record<string, unknown>, confirmation: Confirmation) {
	return c.env.DB.$transaction(async tx => once(tx, c, `notification.retry:${id}`, raw, async () => {
		const campaign = await campaignForUpdate(tx, id);
		const expectedVersion = Number(raw.executionVersion ?? raw.execution_version ?? campaign.execution_version);
		if (expectedVersion !== Number(campaign.execution_version)) fail("EXECUTION_VERSION_CONFLICT", "执行版本已变化", 409);
		const failed = await queryOne<{ n: number }>(tx, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND status='FAILED'`, [id]);
		confirm(c, "notification.retry", id, Number(campaign.execution_version), { executionVersion: expectedVersion, failedCount: failed?.n || 0 }, confirmation);
		await execute(tx, `UPDATE notification_campaigns SET status='SENDING',finished_at=NULL,execution_version=execution_version+1 WHERE id=?`, [id]);
		await execute(tx, `UPDATE notification_recipients SET status='PENDING',attempts=0,next_run_at=now(),error_code=NULL,lease_until=NULL WHERE campaign_id=? AND status='FAILED'`, [id]);
		await audit(tx, c, "notification.retry", id, confirmation.reason, { failed: failed?.n || 0 }, { status: "SENDING" });
		return { id, state: "SENDING", retried: failed?.n || 0 };
	}));
}

export async function campaignDetail(c: AppContext, id: string) {
	const campaign = await queryOne<NotificationCampaignRow>(c.env.DB, `SELECT * FROM notification_campaigns WHERE id=?`, [id]);
	if (!campaign) fail("CAMPAIGN_NOT_FOUND", "发送批次不存在", 404);
	const counts = await queryAll<{ status: string; n: number }>(c.env.DB, `SELECT status, count(*)::int AS n FROM notification_recipients WHERE campaign_id=? GROUP BY status`, [id]);
	const byStatus: Record<string, number> = { SNAPSHOT: 0, PENDING: 0, DELIVERED: 0, SKIPPED: 0, STOPPED: 0, FAILED: 0 };
	for (const row of counts) byStatus[row.status] = row.n;
	const revoked = await queryOne<{ n: number }>(c.env.DB, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND delivered_at IS NOT NULL AND revoked_at IS NOT NULL AND read_at IS NULL`, [id]);
	const read = await queryOne<{ n: number }>(c.env.DB, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND delivered_at IS NOT NULL AND read_at IS NOT NULL`, [id]);
	const frozen = Object.values(byStatus).reduce((a, b) => a + b, 0);
	const metrics = campaignMetrics({
		frozen: campaign.status === "PREVIEW" ? 0 : frozen, pending: byStatus.PENDING, stopped: byStatus.STOPPED,
		skipped: byStatus.SKIPPED, failed: byStatus.FAILED, delivered: byStatus.DELIVERED,
		revokedUnread: revoked?.n || 0, read: read?.n || 0,
	});
	return { id: campaign.id, status: campaign.status, executionVersion: campaign.execution_version, templateSnapshot: campaign.template_snapshot, audience: campaign.audience, snapshotAt: campaign.snapshot_at, expiresAt: campaign.expires_at, scheduledAt: campaign.scheduled_at, stopReason: campaign.stop_reason, createdAt: campaign.created_at, finishedAt: campaign.finished_at, counts: byStatus, metrics };
}

export async function listCampaigns(c: AppContext, status?: string) {
	const rows = await queryAll<NotificationCampaignRow>(c.env.DB, `SELECT * FROM notification_campaigns WHERE status<>'PREVIEW' ${status ? "AND status=?" : ""} ORDER BY created_at DESC,id DESC LIMIT 100`, status ? [status] : []);
	return Promise.all(rows.map(row => campaignDetail(c, row.id)));
}

export async function listCampaignRecipients(c: AppContext, id: string, query: { state?: string; cursor?: string; limit?: number }) {
	const limit = Math.min(100, Math.max(1, query.limit || 50));
	const stateFilter = query.state || "";
	const map: Record<string, string> = { pending: "PENDING", delivered: "DELIVERED", read: "READ", revoked: "REVOKED", skipped: "SKIPPED", stopped: "STOPPED", failed: "FAILED", snapshot: "SNAPSHOT" };
	const where: string[] = ["r.campaign_id=?"]; const bind: unknown[] = [id];
	if (stateFilter) {
		if (map[stateFilter]) {
			if (stateFilter === "read") where.push("r.read_at IS NOT NULL");
			else if (stateFilter === "revoked") where.push("r.revoked_at IS NOT NULL AND r.read_at IS NULL");
			else { where.push("r.status=?"); bind.push(map[stateFilter]); }
		}
	}
	if (query.cursor) { where.push("r.user_id > ?"); bind.push(query.cursor); }
	bind.push(limit + 1);
	const rows = await queryAll<{ user_id: string; status: string; attempts: number; error_code: string | null; delivered_at: string | null; read_at: string | null; revoked_at: string | null; notification_id: string | null }>(c.env.DB, `SELECT r.user_id,r.status,r.attempts,r.error_code,r.delivered_at,r.read_at,r.revoked_at,r.notification_id FROM notification_recipients r WHERE ${where.join(" AND ")} ORDER BY r.user_id ASC LIMIT ?`, bind);
	const page = rows.slice(0, limit);
	return {
		items: page.map(row => ({ userId: row.user_id.slice(0, 6) + "***", status: row.status, attempts: row.attempts, errorCode: row.error_code, deliveredAt: row.delivered_at, readAt: row.read_at, revokedAt: row.revoked_at })),
		nextCursor: rows.length > limit ? page.at(-1)?.user_id : null,
	};
}

export async function legacySendNotification(c: AppContext, input: { audience: "all" | "users"; userIds?: string[]; type: string; title: string; body: string; actionUrl?: string | null; metadata?: Record<string, unknown> | null }) {
	const userIds = input.userIds || [];
	const audience = input.audience === "all" ? { rules: [{ type: "all" }], match: "all" as const, excludeUserIds: [], excludeEmails: [] } : normalizeAudience({ mode: "ids", ids: userIds });
	const now = new Date();
	const resolved = await resolveAudience(c.env.DB, audience, now);
	if (input.audience === "users" && (resolved.users.length !== new Set(userIds).size || resolved.stats.unmatched > 0 || resolved.stats.ambiguous > 0)) fail("NOTIFICATION_RECIPIENT_INVALID", "部分接收用户不存在或不可用", 409);
	if (resolved.users.length > 10_000) throw new AppError("单次全站消息超过 10000 人，请改用分批活动", { status: 413, code: "notification_audience_too_large" });
	const snapshot: TemplateSnapshot = { key: "legacy_manual", version: 1, type: input.type || "system", title: input.title, body: input.body, actionUrl: input.actionUrl ?? null, variables: [] };
	const campaignId = crypto.randomUUID();
	const nowIso = now.toISOString();
	await c.env.DB.$transaction(async tx => {
		await execute(tx, `INSERT INTO notification_campaigns(id,request_key,event_key,template_snapshot,audience,snapshot_at,expires_at,status,execution_version) VALUES(?,?,NULL,?::jsonb,?::jsonb,?::timestamptz,?::timestamptz,'SENDING',1)`, [campaignId, `legacy:${crypto.randomUUID()}`, JSON.stringify(snapshot), JSON.stringify(audience), nowIso, nowIso]);
		for (const user of resolved.users) {
			await execute(tx, `INSERT INTO notification_recipients(campaign_id,user_id,variables,status,next_run_at) VALUES(?,?,?::jsonb,'PENDING',now())`, [campaignId, user.id, JSON.stringify({ userId: user.id, login: user.login, name: user.name || user.login })]);
		}
	});
	for (let i = 0; i < 100; i += 1) {
		const res = await deliverBatch(c as unknown as Pick<AppContext, "env">, campaignId);
		if (res.scanned < 200) break;
	}
	const delivered = await queryOne<{ n: number }>(c.env.DB, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND status='DELIVERED'`, [campaignId]);
	return { createdCount: delivered?.n || 0, createdAt: nowIso, campaignId };
}

export async function getUserNotificationPreferences(c: AppContext, userId: string) {
	const row = await queryOne<{ promo_enabled: boolean; quiet_start: string | null; quiet_end: string | null; timezone: string }>(c.env.DB, `SELECT promo_enabled,quiet_start,quiet_end,timezone FROM notification_preferences WHERE user_id=?`, [userId]);
	return row ? { promoEnabled: row.promo_enabled, quietStart: row.quiet_start, quietEnd: row.quiet_end, timezone: row.timezone } : { promoEnabled: true, quietStart: null, quietEnd: null, timezone: "Asia/Shanghai" };
}

export async function setUserNotificationPreferences(c: AppContext, userId: string, raw: Record<string, unknown>) {
	const promoEnabled = raw.promoEnabled !== false;
	const quietStart = raw.quietStart ? String(raw.quietStart) : null;
	const quietEnd = raw.quietEnd ? String(raw.quietEnd) : null;
	if ((quietStart && !/^\d{2}:\d{2}$/.test(quietStart)) || (quietEnd && !/^\d{2}:\d{2}$/.test(quietEnd)) || Boolean(quietStart) !== Boolean(quietEnd)) fail("QUIET_HOURS_INVALID", "静默时段格式无效");
	const timezone = String(raw.timezone || "Asia/Shanghai");
	try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(); } catch { fail("TIMEZONE_INVALID", "时区无效"); }
	await execute(c.env.DB, `INSERT INTO notification_preferences(user_id,promo_enabled,quiet_start,quiet_end,timezone) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET promo_enabled=EXCLUDED.promo_enabled,quiet_start=EXCLUDED.quiet_start,quiet_end=EXCLUDED.quiet_end,timezone=EXCLUDED.timezone`, [userId, promoEnabled, quietStart, quietEnd, timezone]);
	return { promoEnabled, quietStart, quietEnd, timezone };
}

/** 业务事件驱动的单条站内通知：同一 event_key 只入箱一次，并保留批次统计。 */
export async function enqueueSingleNotification(tx: Tx, input: { eventKey: string; type: string; userId: string; title: string; body: string; actionUrl?: string | null; metadata?: Record<string, unknown> }) {
	if (!input.userId || !input.eventKey) return { created: false, notificationId: null };
	const nowIso = new Date().toISOString();
	const campaignId = crypto.randomUUID();
	const snapshot: TemplateSnapshot = { key: `event_${input.type}`, version: 1, type: input.type, title: input.title, body: input.body, actionUrl: input.actionUrl ?? null, variables: [] };
	const inserted = await queryOne<{ id: string }>(tx, `INSERT INTO notification_campaigns(id,request_key,event_key,template_snapshot,audience,snapshot_at,expires_at,status,execution_version,finished_at) VALUES(?,?,?,?::jsonb,?::jsonb,?::timestamptz,?::timestamptz,'COMPLETED',1,?::timestamptz) ON CONFLICT(event_key) DO NOTHING RETURNING id`, [campaignId, `event:${input.eventKey}`, input.eventKey, JSON.stringify(snapshot), JSON.stringify({ rules: [{ type: "ids", ids: [input.userId], emails: [] }], match: "all", excludeUserIds: [], excludeEmails: [] }), nowIso, nowIso, nowIso]);
	if (!inserted) return { created: false, notificationId: null };
	const notificationId = crypto.randomUUID();
	await execute(tx, `INSERT INTO user_notifications(id,user_id,type,title,body,action_url,metadata_json,read_at,created_at,campaign_id) VALUES(?,?,?,?,?,?,?,NULL,?,?) ON CONFLICT(campaign_id,user_id) WHERE campaign_id IS NOT NULL DO NOTHING`, [notificationId, input.userId, input.type, input.title.slice(0, 120), input.body.slice(0, 2000), input.actionUrl ?? null, JSON.stringify(input.metadata || { eventKey: input.eventKey }), nowIso, campaignId]);
	await execute(tx, `INSERT INTO notification_recipients(campaign_id,user_id,variables,status,notification_id,delivered_at) VALUES(?,?,?::jsonb,'DELIVERED',?,?::timestamptz) ON CONFLICT(campaign_id,user_id) DO NOTHING`, [campaignId, input.userId, JSON.stringify({ userId: input.userId }), notificationId, nowIso]);
	return { created: true, notificationId };
}

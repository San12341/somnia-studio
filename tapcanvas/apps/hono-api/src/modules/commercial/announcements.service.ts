import type { AppContext } from "../../types";
import { execute, queryAll, queryOne, type SqlClient } from "../../db/db";
import { audit, confirm, fail, once, preview, type Confirmation } from "./security";
import { resolveAuth } from "../../middleware/auth";

export type AnnouncementRow = {
	id: string; version: number; position_key: string; audience: string; title: string;
	source_format: string; source_body: string; clean_html: string; button: { label: string; url: string } | null;
	start_at: string; end_at: string; priority: number; sort_weight: number; dismiss_policy: string;
	notice_version: number; state: string; published_at: string | null; offline_at: string | null;
};

const ALLOWED_TAGS = new Set(["p", "br", "strong", "b", "em", "i", "a", "ul", "ol", "li", "h1", "h2", "h3", "blockquote", "code", "pre", "img", "span", "div"]);
const POSITIONS = new Set(["banner", "home_modal", "maintenance"]);
const AUDIENCES = new Set(["all", "authenticated"]);
const DISMISS_POLICIES = new Set(["session", "day", "version", "none"]);

function escapeHtml(raw: string): string {
	return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function safeUrl(raw: string): string | null {
	const value = raw.trim();
	if (value.startsWith("/") && !value.startsWith("//")) return value;
	if (/^https:\/\//i.test(value)) return value;
	return null;
}

/** 允许标签和属性的最小清洗；任何危险协议与事件属性直接移除。 */
export function sanitizeHtml(input: string): string {
	let html = input.replace(/<\s*(script|style|iframe|object|embed|form|svg|math)[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
	let openAnchors = 0;
	html = html.replace(/<\s*\/?\s*[a-zA-Z][^>]*>/g, (tag) => {
		const match = tag.match(/^<\s*(\/?)\s*([a-zA-Z0-9]+)([\s\S]*?)(\/?)\s*>$/);
		if (!match) return "";
		const closing = match[1] === "/";
		const name = match[2].toLowerCase();
		const attrs = match[3] || "";
		if (!ALLOWED_TAGS.has(name)) return "";
		if (name === "a" && closing) { if (openAnchors > 0) { openAnchors -= 1; return "</a>"; } return ""; }
		if (closing) return `</${name}>`;
		if (name === "br") return "<br />";
		if (name === "img") {
			const src = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] || "";
			const alt = attrs.match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] || "";
			const safe = safeUrl(src);
			return safe ? `<img src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}" loading="lazy" />` : "";
		}
		if (name === "a") {
			const href = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1] || "";
			const safe = safeUrl(href);
			if (!safe) return "";
			openAnchors += 1;
			return `<a href="${escapeHtml(safe)}"${safe.startsWith("https://") ? ' target="_blank" rel="noopener noreferrer"' : ""}>`;
		}
		return `<${name}>`;
	});
	return html;
}

function markdownToHtml(markdown: string): string {
	const escaped = escapeHtml(markdown.trim());
	const blocks = escaped.split(/\n{2,}/).map(block => {
		const inline = block
			.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
			.replace(/\*([^*]+)\*/g, "<em>$1</em>")
			.replace(/`([^`]+)`/g, "<code>$1</code>")
			.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => {
				const safe = safeUrl(String(url));
				return safe ? `<a href="${escapeHtml(safe)}"${safe.startsWith("https://") ? ' target="_blank" rel="noopener noreferrer"' : ""}>${label}</a>` : String(label);
			});
		if (/^###\s+/.test(inline)) return `<h3>${inline.replace(/^###\s+/, "")}</h3>`;
		if (/^##\s+/.test(inline)) return `<h2>${inline.replace(/^##\s+/, "")}</h2>`;
		if (/^#\s+/.test(inline)) return `<h1>${inline.replace(/^#\s+/, "")}</h1>`;
		if (/^[-*]\s+/m.test(inline)) return `<ul>${inline.split("\n").map(line => `<li>${line.replace(/^[-*]\s+/, "")}</li>`).join("")}</ul>`;
		return `<p>${inline.replace(/\n/g, "<br />")}</p>`;
	});
	return blocks.join("");
}

export function renderAnnouncementHtml(format: string, body: string): string {
	if (format === "html") return sanitizeHtml(body);
	return sanitizeHtml(markdownToHtml(body));
}

export function validateAnnouncementInput(input: Record<string, unknown>): Record<string, unknown> {
	const positionKey = String(input.positionKey || input.position_key || "");
	const audience = String(input.audience || "all");
	const title = String(input.title || "").trim();
	const sourceFormat = String(input.sourceFormat || input.source_format || "markdown");
	const sourceBody = String(input.sourceBody || input.source_body || "");
	const startAt = String(input.startAt || input.start_at || "");
	const endAt = String(input.endAt || input.end_at || "");
	const dismissPolicy = String(input.dismissPolicy || input.dismiss_policy || "version");
	const priority = Number(input.priority ?? 0);
	const sortWeight = Number(input.sortWeight ?? input.sort_weight ?? 0);
	const noticeVersion = Math.max(1, Number(input.noticeVersion ?? input.notice_version ?? 1));
	if (!POSITIONS.has(positionKey)) fail("ANNOUNCEMENT_POSITION_INVALID", "公告位置无效");
	if (!AUDIENCES.has(audience)) fail("ANNOUNCEMENT_AUDIENCE_INVALID", "公告受众无效");
	if (!title || title.length > 120) fail("ANNOUNCEMENT_TITLE_INVALID", "公告标题须为 1-120 字");
	if (!sourceBody.trim() || sourceBody.length > 20000) fail("ANNOUNCEMENT_BODY_INVALID", "公告正文不能为空");
	if (!["markdown", "html"].includes(sourceFormat)) fail("ANNOUNCEMENT_FORMAT_INVALID", "正文格式无效");
	if (!DISMISS_POLICIES.has(dismissPolicy)) fail("ANNOUNCEMENT_DISMISS_INVALID", "关闭策略无效");
	if (!Number.isInteger(priority) || Math.abs(priority) > 10000 || !Number.isInteger(sortWeight) || Math.abs(sortWeight) > 10000) fail("ANNOUNCEMENT_ORDER_INVALID", "优先级或排序无效");
	const startMs = Date.parse(startAt); const endMs = Date.parse(endAt);
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) fail("ANNOUNCEMENT_WINDOW_INVALID", "生效时间窗无效");
	const buttonRaw = input.button as { label?: unknown; url?: unknown } | null | undefined;
	let button: { label: string; url: string } | null = null;
	if (buttonRaw && (buttonRaw.label || buttonRaw.url)) {
		const label = String(buttonRaw.label || "").trim().slice(0, 40);
		const url = safeUrl(String(buttonRaw.url || ""));
		if (!label || !url) fail("ANNOUNCEMENT_BUTTON_INVALID", "公告按钮文案或链接无效");
		button = { label, url };
	}
	return {
		positionKey, audience, title, sourceFormat, sourceBody, cleanHtml: renderAnnouncementHtml(sourceFormat, sourceBody),
		button, startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString(),
		priority, sortWeight, dismissPolicy, noticeVersion,
	};
}

export function announcementMatches(row: Pick<AnnouncementRow, "state" | "start_at" | "end_at" | "audience" | "offline_at">, nowMs: number, authenticated: boolean): boolean {
	if (!["PUBLISHED", "SCHEDULED"].includes(row.state) || row.offline_at) return false;
	if (row.audience === "authenticated" && !authenticated) return false;
	const start = Date.parse(row.start_at); const end = Date.parse(row.end_at);
	return Number.isFinite(start) && Number.isFinite(end) && start <= nowMs && nowMs < end;
}

export function selectActiveAnnouncements<T extends Pick<AnnouncementRow, "state" | "start_at" | "end_at" | "audience" | "offline_at" | "position_key" | "priority" | "sort_weight" | "id" | "published_at">>(rows: T[], nowMs: number, authenticated: boolean): T[] {
	const order = (a: T, b: T) => {
		if (a.position_key === "maintenance" && b.position_key !== "maintenance") return -1;
		if (b.position_key === "maintenance" && a.position_key !== "maintenance") return 1;
		if (b.priority !== a.priority) return b.priority - a.priority;
		if (a.sort_weight !== b.sort_weight) return a.sort_weight - b.sort_weight;
		const pa = a.published_at ? Date.parse(a.published_at) : 0; const pb = b.published_at ? Date.parse(b.published_at) : 0;
		if (pa !== pb) return pa - pb;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	};
	return rows.filter(row => announcementMatches(row, nowMs, authenticated)).sort(order);
}

export function nextChangeAt(rows: AnnouncementRow[], nowMs: number): string | null {
	const times = rows.flatMap(row => [Date.parse(row.start_at), Date.parse(row.end_at)]).filter(t => Number.isFinite(t) && t > nowMs);
	return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

export function dismissUntil(policy: string, now: Date): string | null {
	if (policy === "version" || policy === "none") return policy === "none" ? new Date(now.getTime() + 365 * 86400_000).toISOString() : null;
	if (policy === "session") return new Date(now.getTime() + 12 * 3600_000).toISOString();
	const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
	const local = fmt.format(now);
	const next = new Date(`${local}T00:00:00+08:00`); next.setUTCDate(next.getUTCDate() + 1);
	return next.toISOString();
}

export async function activateDueAnnouncements(db: SqlClient, now = new Date()): Promise<number> {
	const nowIso = now.toISOString();
	let changed = 0;
	const expired = await queryAll<{ id: string; version: number }>(db, `UPDATE announcements SET state='EXPIRED' WHERE state='PUBLISHED' AND end_at <= ?::timestamptz RETURNING id,version`, [nowIso]);
	changed += expired.length;
	const due = await queryAll<{ id: string; version: number }>(db, `SELECT id,version FROM announcements WHERE state='SCHEDULED' AND start_at <= ?::timestamptz AND end_at > ?::timestamptz ORDER BY start_at,version`, [nowIso, nowIso]);
	for (const row of due) {
		await execute(db, `UPDATE announcements SET state='OFFLINE',offline_at=COALESCE(offline_at,?) WHERE id=? AND state='PUBLISHED' AND version<>?`, [nowIso, row.id, row.version]).catch(() => undefined);
		await execute(db, `UPDATE announcements SET state='PUBLISHED',published_at=COALESCE(published_at,?) WHERE id=? AND version=? AND state='SCHEDULED'`, [nowIso, row.id, row.version]).catch(() => undefined);
		changed += 1;
	}
	return changed;
}

export async function optionalUser(c: AppContext): Promise<{ userId: string | null; authenticated: boolean }> {
	try {
		const resolved = await resolveAuth(c);
		if (!resolved) return { userId: null, authenticated: false };
		const user = await queryOne<{ guest: number; disabled: number; deleted_at: string | null }>(c.env.DB, `SELECT guest,disabled,deleted_at FROM users WHERE id=?`, [resolved.payload.sub]);
		if (!user || user.disabled || user.deleted_at || user.guest) return { userId: resolved.payload.sub, authenticated: false };
		return { userId: resolved.payload.sub, authenticated: true };
	} catch {
		return { userId: null, authenticated: false };
	}
}

export async function publicAnnouncements(c: AppContext, position?: string) {
	const now = new Date();
	await activateDueAnnouncements(c.env.DB, now).catch(() => undefined);
	const auth = await optionalUser(c);
	const rows = await queryAll<AnnouncementRow>(c.env.DB, `SELECT * FROM announcements WHERE (state='PUBLISHED' OR state='SCHEDULED') ${position ? "AND position_key=?" : ""} ORDER BY priority DESC,sort_weight ASC`, position ? [position] : []);
	const live = selectActiveAnnouncements(rows, now.getTime(), auth.authenticated);
	const dismissals = new Map<string, string | null>();
	if (auth.userId && live.length) {
		const ids = live.map(r => r.id);
		const marks = await queryAll<{ announcement_id: string; notice_version: number; until_at: string | null }>(c.env.DB, `SELECT announcement_id,notice_version,until_at FROM announcement_dismissals WHERE user_id=? AND announcement_id = ANY(?::text[])`, [auth.userId, `{${ids.join(",")}}`]);
		for (const mark of marks) {
			const row = live.find(r => r.id === mark.announcement_id);
			if (!row || mark.notice_version !== row.notice_version) continue;
			if (mark.until_at && Date.parse(mark.until_at) <= now.getTime()) continue;
			dismissals.set(mark.announcement_id, mark.until_at);
		}
	}
	return {
		items: live.map(row => ({
			id: row.id, version: row.version, positionKey: row.position_key, audience: row.audience, title: row.title,
			html: row.clean_html, button: row.button, startAt: row.start_at, endAt: row.end_at, priority: row.priority,
			sortWeight: row.sort_weight, dismissPolicy: row.dismiss_policy, noticeVersion: row.notice_version,
			publishedAt: row.published_at, dismissed: dismissals.has(row.id), dismissedUntil: dismissals.get(row.id) ?? null,
		})),
		serverTime: now.toISOString(),
		nextChangeAt: nextChangeAt(rows, now.getTime()),
	};
}

export async function dismissAnnouncement(c: AppContext, userId: string, announcementId: string, noticeVersion: number) {
	const row = await queryOne<AnnouncementRow>(c.env.DB, `SELECT * FROM announcements WHERE id=? AND version=(SELECT MAX(version) FROM announcements WHERE id=?) AND state IN ('PUBLISHED','SCHEDULED')`, [announcementId, announcementId]);
	if (!row) fail("ANNOUNCEMENT_NOT_FOUND", "公告不存在", 404);
	if (noticeVersion !== row.notice_version) fail("NOTICE_VERSION_STALE", "公告版本已变化", 409);
	if (row.audience === "authenticated") {
		const user = await queryOne<{ guest: number }>(c.env.DB, `SELECT guest FROM users WHERE id=?`, [userId]);
		if (!user || user.guest) fail("AUTH_REQUIRED", "请先登录", 403);
	}
	const now = new Date();
	const until = dismissUntil(row.dismiss_policy, now);
	await execute(c.env.DB, `INSERT INTO announcement_dismissals(user_id,announcement_id,notice_version,dismissed_at,until_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,announcement_id,notice_version) DO UPDATE SET dismissed_at=EXCLUDED.dismissed_at,until_at=EXCLUDED.until_at`, [userId, announcementId, noticeVersion, now.toISOString(), until]);
	return { announcementId, noticeVersion, dismissedAt: now.toISOString(), untilAt: until };
}

export async function recordAnnouncementEvent(c: AppContext, id: string, input: { version?: number; kind?: string; eventId?: string }) {
	const kind = String(input.kind || "");
	if (!["view", "click"].includes(kind)) fail("EVENT_KIND_INVALID", "事件类型无效");
	const eventId = String(input.eventId || "").trim();
	if (!eventId || eventId.length > 128 || !/^[\x21-\x7e]+$/.test(eventId)) fail("EVENT_ID_INVALID", "事件标识无效");
	const row = await queryOne<AnnouncementRow>(c.env.DB, `SELECT * FROM announcements WHERE id=? AND version=?`, [id, Number(input.version || 0)]);
	if (!row || !["PUBLISHED", "SCHEDULED"].includes(row.state)) fail("ANNOUNCEMENT_NOT_FOUND", "公告不存在", 404);
	const auth = await optionalUser(c);
	if (!announcementMatches(row, Date.now(), auth.authenticated)) fail("ANNOUNCEMENT_NOT_ACTIVE", "公告不在展示时间窗", 409);
	await execute(c.env.DB, `INSERT INTO announcement_events(event_id,announcement_id,version,kind) VALUES(?,?,?,?) ON CONFLICT(event_id) DO NOTHING`, [eventId, id, row.version, kind]);
	return { accepted: true, eventId, kind };
}

export async function listAdminAnnouncements(c: AppContext) {
	await activateDueAnnouncements(c.env.DB).catch(() => undefined);
	const rows = await queryAll<AnnouncementRow & { views: number; clicks: number }>(c.env.DB, `
		SELECT a.*,
		 (SELECT count(*)::int FROM announcement_events e WHERE e.announcement_id=a.id AND e.version=a.version AND e.kind='view') AS views,
		 (SELECT count(*)::int FROM announcement_events e WHERE e.announcement_id=a.id AND e.version=a.version AND e.kind='click') AS clicks
		FROM announcements a ORDER BY a.start_at DESC, a.version DESC LIMIT 200`);
	return rows.map(row => ({
		id: row.id, version: row.version, positionKey: row.position_key, audience: row.audience, title: row.title,
		sourceFormat: row.source_format, sourceBody: row.source_body, html: row.clean_html, button: row.button,
		startAt: row.start_at, endAt: row.end_at, priority: row.priority, sortWeight: row.sort_weight,
		dismissPolicy: row.dismiss_policy, noticeVersion: row.notice_version, state: row.state,
		publishedAt: row.published_at, offlineAt: row.offline_at, views: row.views, clicks: row.clicks,
	}));
}

export async function createAnnouncement(c: AppContext, raw: Record<string, unknown>) {
	const input = validateAnnouncementInput(raw);
	return c.env.DB.$transaction(async tx => once(tx, c, "announcement.create", input, async () => {
		const id = crypto.randomUUID();
		await execute(tx, `INSERT INTO announcements(id,version,position_key,audience,title,source_format,source_body,clean_html,button,start_at,end_at,priority,sort_weight,dismiss_policy,notice_version,state) VALUES(?,1,?,?,?,?,?,?,?::jsonb,?::timestamptz,?::timestamptz,?,?,?,?,'DRAFT')`, [id, input.positionKey, input.audience, input.title, input.sourceFormat, input.sourceBody, input.cleanHtml, input.button ? JSON.stringify(input.button) : null, input.startAt, input.endAt, input.priority, input.sortWeight, input.dismissPolicy, input.noticeVersion]);
		await audit(tx, c, "announcement.create", id, "新建公告草稿", null, { version: 1, title: input.title, positionKey: input.positionKey });
		return { id, version: 1, state: "DRAFT" };
	}));
}

export async function updateAnnouncement(c: AppContext, id: string, raw: Record<string, unknown>) {
	return c.env.DB.$transaction(async tx => once(tx, c, "announcement.update", { id, ...raw }, async () => {
		const latest = await queryOne<AnnouncementRow>(tx, `SELECT * FROM announcements WHERE id=? ORDER BY version DESC LIMIT 1 FOR UPDATE`, [id]);
		if (!latest) fail("ANNOUNCEMENT_NOT_FOUND", "公告不存在", 404);
		const input = validateAnnouncementInput({ ...latest, ...raw, positionKey: raw.positionKey ?? latest.position_key, sourceBody: raw.sourceBody ?? latest.source_body, sourceFormat: raw.sourceFormat ?? latest.source_format });
		const version = latest.version + 1;
		await execute(tx, `INSERT INTO announcements(id,version,position_key,audience,title,source_format,source_body,clean_html,button,start_at,end_at,priority,sort_weight,dismiss_policy,notice_version,state) VALUES(?,?,?,?,?,?,?,?,?::jsonb,?::timestamptz,?::timestamptz,?,?,?,?,'DRAFT')`, [id, version, input.positionKey, input.audience, input.title, input.sourceFormat, input.sourceBody, input.cleanHtml, input.button ? JSON.stringify(input.button) : null, input.startAt, input.endAt, input.priority, input.sortWeight, input.dismissPolicy, input.noticeVersion]);
		await audit(tx, c, "announcement.update", id, "公告修改生成新草稿", { version: latest.version }, { version });
		return { id, version, state: "DRAFT" };
	}));
}

export async function publishAnnouncement(c: AppContext, id: string, raw: Record<string, unknown>, confirmation: Confirmation) {
	return c.env.DB.$transaction(async tx => once(tx, c, "announcement.publish", { id, ...raw }, async () => {
		const version = Number(raw.version || 0);
		const row = await queryOne<AnnouncementRow>(tx, `SELECT * FROM announcements WHERE id=? AND version=? FOR UPDATE`, [id, version]);
		if (!row) fail("ANNOUNCEMENT_NOT_FOUND", "公告版本不存在", 404);
		if (row.state !== "DRAFT") fail("ANNOUNCEMENT_STATE_CONFLICT", "仅草稿可发布", 409);
		const payload = {
			version, startAt: raw.startAt || row.start_at, endAt: raw.endAt || row.end_at,
			renotify: raw.renotify === true,
		};
		confirm(c, "announcement.publish", id, version, payload, confirmation);
		const startMs = Date.parse(String(payload.startAt)); const endMs = Date.parse(String(payload.endAt));
		if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) fail("ANNOUNCEMENT_WINDOW_INVALID", "生效时间窗无效");
		const now = new Date();
		const previous = await queryOne<AnnouncementRow>(tx, `SELECT * FROM announcements WHERE id=? AND state IN ('PUBLISHED','SCHEDULED') AND version<>? FOR UPDATE`, [id, version]);
		const noticeVersion = payload.renotify ? Math.max(1, (previous?.notice_version || row.notice_version) + 1) : row.notice_version;
		const state = startMs <= now.getTime() && endMs > now.getTime() ? "PUBLISHED" : startMs > now.getTime() ? "SCHEDULED" : "EXPIRED";
		if (previous) {
			await execute(tx, `UPDATE announcements SET state='OFFLINE',offline_at=COALESCE(offline_at,?) WHERE id=? AND version=?`, [now.toISOString(), id, previous.version]);
		}
		if (state === "PUBLISHED") {
			await execute(tx, `UPDATE announcements SET state='OFFLINE',offline_at=COALESCE(offline_at,?) WHERE id=? AND state='PUBLISHED' AND version<>?`, [now.toISOString(), id, version]);
		}
		await execute(tx, `UPDATE announcements SET start_at=?::timestamptz,end_at=?::timestamptz,notice_version=?,state=?,published_at=CASE WHEN ?='PUBLISHED' THEN now() ELSE published_at END,offline_at=NULL WHERE id=? AND version=?`, [new Date(startMs).toISOString(), new Date(endMs).toISOString(), noticeVersion, state, state, id, version]);
		await audit(tx, c, "announcement.publish", id, confirmation.reason, { state: previous?.state || row.state, version: previous?.version || null }, { version, state, noticeVersion, startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString() });
		return { id, version, state, noticeVersion };
	}));
}

export async function offlineAnnouncement(c: AppContext, id: string, raw: Record<string, unknown>, confirmation: Confirmation) {
	return c.env.DB.$transaction(async tx => once(tx, c, "announcement.offline", { id, ...raw }, async () => {
		const version = Number(raw.version || 0);
		const row = await queryOne<AnnouncementRow>(tx, `SELECT * FROM announcements WHERE id=? AND version=? FOR UPDATE`, [id, version]);
		if (!row) fail("ANNOUNCEMENT_NOT_FOUND", "公告版本不存在", 404);
		if (!["PUBLISHED", "SCHEDULED"].includes(row.state)) fail("ANNOUNCEMENT_STATE_CONFLICT", "仅已发布或排期公告可下线", 409);
		confirm(c, "announcement.offline", id, version, { version }, confirmation);
		const nowIso = new Date().toISOString();
		await execute(tx, `UPDATE announcements SET state='OFFLINE',offline_at=? WHERE id=? AND version=?`, [nowIso, id, version]);
		await audit(tx, c, "announcement.offline", id, confirmation.reason, { state: row.state }, { state: "OFFLINE", offlineAt: nowIso });
		return { id, version, state: "OFFLINE", offlineAt: nowIso };
	}));
}

export function announcementPreview(row: AnnouncementRow, atIso: string, authenticated: boolean) {
	const at = Date.parse(atIso);
	if (!Number.isFinite(at)) fail("PREVIEW_TIME_INVALID", "预览时间无效");
	const matches = announcementMatches({ ...row, state: "PUBLISHED" }, at, authenticated);
	return { matches, html: row.clean_html, title: row.title, button: row.button, positionKey: row.position_key, audience: row.audience, startAt: row.start_at, endAt: row.end_at };
}

export { preview };

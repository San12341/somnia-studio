import { createHmac, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { AppContext } from "../../types";
import { AppError } from "../../middleware/error";
import { resolveAllowedCorsOrigin } from "../../middleware/http-security";
import { execute, queryOne } from "../../db/db";

export type Tx = Prisma.TransactionClient;
export function fail(code: string, message: string, status: 403 | 404 | 409 | 422 | 429 | 503 = 422): never {
	throw new AppError(message, { status, code });
}
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}
export function fingerprint(c: AppContext, value: unknown): string {
	return createHmac("sha256", String(c.env.JWT_SECRET)).update(`commercial-v1:${canonical(value)}`).digest("hex");
}
export function equalToken(a: string, b: string): boolean {
	const x = Buffer.from(a); const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}
export function csrfToken(c: AppContext): string {
	const sid = c.get("authSessionId");
	if (!sid) fail("SESSION_REQUIRED", "请使用登录会话", 403);
	return fingerprint(c, { purpose: "csrf", sid });
}
export function assertWrite(c: AppContext): string {
	const key = c.req.header("Idempotency-Key") || "";
	if (!/^[\x21-\x7e]{8,128}$/.test(key)) fail("IDEMPOTENCY_KEY_REQUIRED", "缺少有效的请求幂等键");
	if (c.req.header("cookie")) {
		const origin = c.req.header("origin") || "";
		if (!resolveAllowedCorsOrigin(origin, c) || !equalToken(c.req.header("X-CSRF-Token") || "", csrfToken(c))) {
			fail("CSRF_REJECTED", "请求来源或防跨站令牌无效", 403);
		}
	}
	return key;
}
export function assertAdmin(c: AppContext): void {
	const auth = c.get("auth") as import("../../middleware/auth").AuthPayload | undefined;
	if (!auth || auth.role !== "admin" || !auth.uniqueAdmin || !c.get("authSessionId") || auth.guest) fail("ADMIN_REQUIRED", "仅唯一管理员可操作", 403);
}
export type Confirmation = { previewId: string; expectedRevision: number; reason: string };
type PreviewPayload = { sid: string; action: string; objectId: string; revision: number; digest: string; expires: number };
export function preview(c: AppContext, action: string, objectId: string, revision: number, input: unknown, impact: unknown) {
	const payload: PreviewPayload = { sid: c.get("authSessionId") || "", action, objectId, revision, digest: fingerprint(c, input), expires: Date.now() + 300_000 };
	const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return { previewId: `${encoded}.${fingerprint(c, encoded)}`, expiresAt: new Date(payload.expires).toISOString(), impact, safeDiff: impact };
}
export function confirm(c: AppContext, action: string, objectId: string, revision: number, input: unknown, confirmation: Confirmation): void {
	if (typeof confirmation.reason !== "string" || !confirmation.reason.trim() || confirmation.reason.length > 500) fail("REASON_REQUIRED", "请填写操作原因");
	const [encoded, sig, extra] = String(confirmation.previewId || "").split(".");
	if (extra || !encoded || !sig || !equalToken(sig, fingerprint(c, encoded))) fail("PREVIEW_INVALID", "确认预览无效", 409);
	let p: PreviewPayload;
	try { p = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as PreviewPayload; } catch { fail("PREVIEW_INVALID", "确认预览无效", 409); }
	if (p.sid !== c.get("authSessionId") || p.action !== action || p.objectId !== objectId || p.revision !== revision || confirmation.expectedRevision !== revision || p.expires < Date.now() || !equalToken(p.digest, fingerprint(c, input))) fail("PREVIEW_STALE", "对象或操作已变化，请重新预览", 409);
}
export async function audit(tx: Tx, c: AppContext, action: string, objectId: string, reason: string, before: unknown, after: unknown) {
	await execute(tx, `INSERT INTO admin_audit_logs(id,admin_id,action,object_type,object_id,before_safe,after_safe,reason,result,request_id,trace_id) VALUES(?,?,?,'commercial',?,?::jsonb,?::jsonb,?,'SUCCESS',?,?)`, [crypto.randomUUID(), c.get("userId"), action, objectId, canonical(before), canonical(after), reason, c.req.header("Idempotency-Key") || "", c.req.header("X-Trace-ID") || crypto.randomUUID()]);
}
export async function onceWithStatus<T>(tx: Tx, c: AppContext, action: string, input: unknown, work: () => Promise<T>): Promise<{ result: T; created: boolean }> {
	const key = assertWrite(c); const actor = c.get("userId"); const digest = fingerprint(c, input);
	await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, canonical([actor, action, key]));
	const old = await queryOne<{ digest: string; response_json: T }>(tx, `SELECT digest,response_json FROM operation_keys WHERE actor_id=? AND action=? AND request_key=?`, [actor, action, key]);
	if (old) {
		if (!equalToken(old.digest, digest)) fail("IDEMPOTENCY_CONFLICT", "同一幂等键的参数不同", 409);
		return { result: old.response_json, created: false };
	}
	const result = await work();
	await execute(tx, `INSERT INTO operation_keys(actor_id,action,request_key,digest,resource_id,state,response_json) VALUES(?,?,?,?,?,'COMPLETED',?::jsonb)`, [actor, action, key, digest, action, canonical(result)]);
	return { result, created: true };
}
export async function once<T>(tx: Tx, c: AppContext, action: string, input: unknown, work: () => Promise<T>): Promise<T> {
	return (await onceWithStatus(tx, c, action, input, work)).result;
}

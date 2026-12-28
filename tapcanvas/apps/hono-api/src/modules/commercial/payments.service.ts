import type { AppContext, WorkerEnv } from "../../types";
import { AppError } from "../../middleware/error";
import { execute, queryAll, queryOne, type SqlClient } from "../../db/db";
import { fail, fingerprint } from "./security";
import { businessDay, order, originalConfig, type Attempt, type Order } from "./orders.service";
import { merchantRef, paymentStatus, secret, version } from "./settings.service";
import { schemas } from "./settings-schema";
import { environment } from "./secrets";
import { parseNotify, providerId, protocolEnum, yuanToFen, verifySignature, type Fields } from "./zpay-protocol";
import { ZpayGateway, type PaymentGateway } from "./zpay-gateway";
import { grantTeamCreditsInTransaction } from "../team/team-credit-batch.service";
import { grantInitialMembershipCredits } from "../commerce/membership-credit.service";
import { cycleMonths, deriveDurationDays, formatLocalAnchor, nthPeriodStart, periodEnd } from "./membership-schedule";

export type PaymentTransaction = {
	id: string; order_id: string; attempt_id: string; environment: string; merchant_ref: string;
	trade_no: string; amount_fen: number; is_primary: boolean; paid_at: string; time_source: string; evidence_key: string; confirmed_at: string;
};
export type Fulfillment = {
	id: string; order_id: string; benefit_key: string; period: number; credits: number; state: string;
	ledger_id: string | null; batch_id: string | null; attempts: number; safe_code: string | null;
};
type QueryResponse = Record<string, unknown>;

function workerContext(env: WorkerEnv): AppContext {
	return { env } as unknown as AppContext;
}

function parseZpayTime(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	const text = raw.trim();
	if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(text)) {
		const ms = Date.parse(text);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	}
	const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
	if (!m) return null;
	const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function evidenceKey(env: string, merchant: string, tradeNo: string): string {
	return `PAID:${env}:${merchant}:${tradeNo}`;
}

export type ConfirmEvidence = {
	source: "NOTIFY" | "QUERY";
	orderId: string;
	attemptId: string;
	tradeNo: string;
	amountFen: number;
	paidAt?: string | null;
	timeSource?: string;
};

/** 已完成验签或可信查单的成功收款唯一入账入口。 */
export async function confirmPaid(c: WorkerEnv, evidence: ConfirmEvidence): Promise<{ duplicate: boolean; primary: boolean; orderId: string }> {
	if (!Number.isSafeInteger(evidence.amountFen) || evidence.amountFen <= 0) fail("AMOUNT_INVALID", "金额无效");
	const envName = environment(c);
	return await c.DB.$transaction(async (tx) => {
		const o = await order(tx, evidence.orderId, undefined, true);
		const a = await queryOne<Attempt>(tx, `SELECT * FROM payment_attempts WHERE id=? AND order_id=? FOR UPDATE`, [evidence.attemptId, evidence.orderId]);
		if (!a) fail("ATTEMPT_NOT_FOUND", "支付尝试不存在", 404);
		if (o.environment !== envName) fail("ENVIRONMENT_MISMATCH", "订单环境不一致", 409);
		if (evidence.amountFen !== o.amount_fen) fail("AMOUNT_MISMATCH", "金额与订单不一致", 409);
		const nowIso = new Date().toISOString();
		const existing = await queryOne<PaymentTransaction>(tx, `SELECT * FROM payment_transactions WHERE environment=? AND merchant_ref=? AND trade_no=? FOR UPDATE`, [o.environment, o.merchant_ref, evidence.tradeNo]);
		if (existing) {
			await execute(tx, `UPDATE payment_events SET last_seen_at=now(),seen_count=seen_count+1 WHERE event_key=?`, [existing.evidence_key]);
			if (existing.order_id !== o.id || existing.attempt_id !== a.id) fail("TRADE_NO_CONFLICT", "交易号已绑定其他订单或支付尝试", 409);
			return { duplicate: true, primary: existing.is_primary, orderId: o.id };
		}
		if (a.expected_trade_no && a.expected_trade_no !== evidence.tradeNo) fail("TRADE_NO_CONFLICT", "交易号与支付尝试已登记编号不一致", 409);
		if (a.state === "PAID") fail("TRADE_NO_CONFLICT", "支付尝试已绑定其他交易号", 409);

		const primary = await queryOne<PaymentTransaction>(tx, `SELECT * FROM payment_transactions WHERE order_id=? AND is_primary=true FOR UPDATE`, [o.id]);
		const isPrimary = !primary;
		const key = evidenceKey(o.environment, o.merchant_ref, evidence.tradeNo);
		await execute(tx, `INSERT INTO payment_events(event_key,attempt_id,source,verified,safe_digest,outcome) VALUES(?,?,?,true,?,'ACCEPTED')`, [key, a.id, evidence.source, fingerprint({ env: c } as AppContext, { orderId: o.id, attemptId: a.id, tradeNo: evidence.tradeNo, amountFen: evidence.amountFen })]);
		const paidAtCandidate = evidence.paidAt && Number.isFinite(Date.parse(evidence.paidAt)) ? new Date(evidence.paidAt).toISOString() : null;
		const paidAt = paidAtCandidate || nowIso;
		await execute(tx, `INSERT INTO payment_transactions(id,order_id,attempt_id,environment,merchant_ref,trade_no,amount_fen,is_primary,paid_at,time_source,evidence_key) VALUES(?,?,?,?,?,?,?,?,?::timestamptz,?,?)`, [crypto.randomUUID(), o.id, a.id, o.environment, o.merchant_ref, evidence.tradeNo, o.amount_fen, isPrimary, paidAt, paidAtCandidate ? (evidence.timeSource || "PROVIDER_TIME") : (evidence.timeSource || "LOCAL_CONFIRMED"), key]);
		await execute(tx, `UPDATE payment_attempts SET state='PAID',expected_trade_no=COALESCE(expected_trade_no,?),lease_until=NULL,next_run_at=NULL WHERE id=?`, [evidence.tradeNo, a.id]);

		if (!isPrimary) {
			// 同一订单的额外真实收款单独保留，不进入第二次履约。
			return { duplicate: false, primary: false, orderId: o.id };
		}
		const late = o.pay_state === "EXPIRED" || Date.parse(o.expires_at) <= Date.parse(nowIso) || o.late_paid;
		await execute(tx, `UPDATE billing_orders SET pay_state='PAID',paid_at=COALESCE(paid_at,?::timestamptz),late_paid=?,fulfillment_state=CASE WHEN fulfillment_state IN ('FULFILLED','REVERSED') THEN fulfillment_state ELSE 'PENDING' END,limit_state='SETTLED',revision=revision+1 WHERE id=?`, [paidAt, late, o.id]);
		// 原日预占一次性释放，实收计入确认日并按商户日限额复核。
		await execute(tx, `UPDATE payment_daily_limits SET reserved_fen=GREATEST(0,reserved_fen-?) WHERE environment=? AND merchant_ref=? AND business_day=?::date`, [o.amount_fen, o.environment, o.merchant_ref, o.limit_day]);
		const confirmDay = businessDay(new Date(nowIso));
		await execute(tx, `INSERT INTO payment_daily_limits(environment,merchant_ref,business_day) VALUES(?,?,?::date) ON CONFLICT DO NOTHING`, [o.environment, o.merchant_ref, confirmDay]);
		await execute(tx, `UPDATE payment_daily_limits SET received_fen=received_fen+? WHERE environment=? AND merchant_ref=? AND business_day=?::date`, [o.amount_fen, o.environment, o.merchant_ref, confirmDay]);
		const received = await queryOne<{ received_fen: number }>(tx, `SELECT received_fen FROM payment_daily_limits WHERE environment=? AND merchant_ref=? AND business_day=?::date`, [o.environment, o.merchant_ref, confirmDay]);
		const cfgVersion = await version(tx, "payment-zpay", o.config_version);
		const cfg = schemas["payment-zpay"].parse(cfgVersion.values_json);
		if (Number(received?.received_fen || 0) > cfg.dailyLimitFen) {
			await execute(tx, `UPDATE billing_orders SET limit_state='OVER_LIMIT' WHERE id=?`, [o.id]);
			const stopScope = "payment-zpay-stop";
			await execute(tx, `INSERT INTO system_settings(scope,suspended,reason) VALUES(?,true,'DAILY_LIMIT_EXCEEDED') ON CONFLICT(scope) DO UPDATE SET suspended=true,reason=CASE WHEN system_settings.suspended THEN system_settings.reason ELSE 'DAILY_LIMIT_EXCEEDED' END,revision=system_settings.revision+1,updated_at=now()`, [stopScope]);
			await execute(tx, `INSERT INTO business_outbox(event_key,kind,object_id,state,payload_json) VALUES(?,?,?,'DONE',?::jsonb) ON CONFLICT DO NOTHING`, [`alert:daily_limit:${o.environment}:${o.merchant_ref}:${confirmDay}`, "payment_alert", o.id, JSON.stringify({ code: "DAILY_LIMIT_EXCEEDED", day: confirmDay })]);
		}
		const snapshot = o.snapshot as { baseCredits?: number; bonusCredits?: number; kind?: string };
		if (snapshot.kind === "MEMBER") {
			await execute(tx, `INSERT INTO order_fulfillments(id,order_id,benefit_key,period,credits,state,next_run_at) VALUES(?,?,'MEMBER',0,0,'PENDING',now()) ON CONFLICT(order_id,benefit_key,period) DO NOTHING`, [crypto.randomUUID(), o.id]);
		} else {
			for (const [benefitKey, credits] of [["BASE", Number(snapshot.baseCredits || 0)], ["BONUS", Number(snapshot.bonusCredits || 0)]] as const) {
				if (credits <= 0) continue;
				await execute(tx, `INSERT INTO order_fulfillments(id,order_id,benefit_key,period,credits,state,next_run_at) VALUES(?,?,?,0,?,'PENDING',now()) ON CONFLICT(order_id,benefit_key,period) DO NOTHING`, [crypto.randomUUID(), o.id, benefitKey, credits]);
			}
		}
		return { duplicate: false, primary: true, orderId: o.id };
	});
}

/** 校验并接纳 GET 异步通知；只返回成功或抛出可映射为纯文本 fail 的错误。 */
export async function acceptZpayNotify(c: AppContext): Promise<{ orderId: string; duplicate: boolean }> {
	const url = new URL(c.req.url);
	const raw = url.search.startsWith("?") ? url.search.slice(1) : "";
	if (!raw) fail("NOTIFY_INVALID", "通知参数为空");
	const fields: Fields = parseNotify(raw);
	const outTradeNo = fields.out_trade_no || "";
	if (!/^[A-Za-z0-9]{1,32}$/.test(outTradeNo)) fail("NOTIFY_INVALID", "商户单号无效");
	const attempt = await queryOne<Attempt>(c.env.DB, `SELECT * FROM payment_attempts WHERE out_trade_no=?`, [outTradeNo]);
	if (!attempt) fail("ORDER_NOT_FOUND", "订单不存在", 404);
	const o = await order(c.env.DB, attempt.order_id);
	const cfg = await originalConfig(c, o);
	if (!verifySignature(fields, cfg.key)) fail("SIGNATURE_INVALID", "签名校验失败", 403);
	const values = cfg.values;
	if (fields.pid !== values.pid) fail("MERCHANT_MISMATCH", "商户号不一致", 409);
	if (fields.out_trade_no !== attempt.out_trade_no) fail("ORDER_MISMATCH", "商户单号不一致", 409);
	if (fields.type !== o.pay_type) fail("TYPE_MISMATCH", "支付方式不一致", 409);
	if (fields.trade_status !== "TRADE_SUCCESS") fail("TRADE_STATUS_INVALID", "交易状态不是成功", 409);
	if (!fields.trade_no) fail("TRADE_NO_MISSING", "缺少渠道交易号", 409);
	const tradeNo = providerId(fields.trade_no);
	const amountFen = yuanToFen(fields.money || "");
	if (amountFen !== o.amount_fen) fail("AMOUNT_MISMATCH", "金额与订单不一致", 409);
	if (fields.name !== undefined && fields.name !== o.snapshot.name) fail("NAME_MISMATCH", "商品名称不一致", 409);
	const result = await confirmPaid(c.env, { source: "NOTIFY", orderId: o.id, attemptId: attempt.id, tradeNo, amountFen, timeSource: "LOCAL_CONFIRMED" });
	return { orderId: result.orderId, duplicate: result.duplicate };
}

export function planQueryPaid(o: Order, a: Attempt, cfg: { values: { pid: string }; key: string }, data: QueryResponse): { paid: boolean; conflict: boolean; tradeNo?: string; paidAt?: string | null; reason?: string } {
	const code = protocolEnum(data.code);
	const status = protocolEnum(data.status);
	if (code !== 1) return { paid: false, conflict: false, reason: "CODE_NOT_PAID" };
	if (status === 0) return { paid: false, conflict: false, reason: "UNPAID" };
	if (status !== 1) return { paid: false, conflict: true, reason: "STATUS_INVALID" };
	if (typeof data.pid !== "string" || data.pid !== cfg.values.pid) return { paid: false, conflict: true, reason: "MERCHANT_MISMATCH" };
	if (typeof data.out_trade_no !== "string" || data.out_trade_no !== a.out_trade_no) return { paid: false, conflict: true, reason: "ORDER_MISMATCH" };
	if (typeof data.type !== "string" || data.type !== o.pay_type) return { paid: false, conflict: true, reason: "TYPE_MISMATCH" };
	if (typeof data.money !== "string") return { paid: false, conflict: true, reason: "AMOUNT_INVALID" };
	let amountFen: number;
	let tradeNo: string;
	try {
		amountFen = yuanToFen(data.money);
		tradeNo = providerId(data.trade_no);
	} catch {
		return { paid: false, conflict: true, reason: "TRADE_OR_AMOUNT_INVALID" };
	}
	if (amountFen !== o.amount_fen) return { paid: false, conflict: true, reason: "AMOUNT_MISMATCH" };
	if (data.name !== undefined && data.name !== o.snapshot.name) return { paid: false, conflict: true, reason: "NAME_MISMATCH" };
	if (a.expected_trade_no && a.expected_trade_no !== tradeNo) return { paid: false, conflict: true, reason: "TRADE_NO_CONFLICT" };
	return { paid: true, conflict: false, tradeNo, paidAt: parseZpayTime(data.endtime) };
}

async function recordObservation(c: Pick<AppContext, "env">, attemptId: string, source: string, outcome: string): Promise<void> {
	const key = `OBS:${source}:${attemptId}:${crypto.randomUUID()}`;
	await execute(c.env.DB, `INSERT INTO payment_events(event_key,attempt_id,source,verified,safe_digest,outcome) VALUES(?,?,?,false,?,?) ON CONFLICT DO NOTHING`, [key, attemptId, source, fingerprint(c as AppContext, { attemptId, outcome }), outcome]);
}

/** 登记一次主动查单任务；只有商户号对应的本地订单可查。 */
export async function enqueueVerify(c: AppContext, orderId: string, options?: { attemptId?: string; userId?: string; admin?: boolean }): Promise<{ id: string; state: string; traceId: string }> {
	const o = await order(c.env.DB, orderId, options?.userId);
	if (o.pay_state === "PAID") return { id: `paid:${o.id}`, state: "PAID", traceId: c.req.header("X-Trace-ID") || crypto.randomUUID() };
	if (!options?.admin) {
		const recent = await queryOne<{ n: number }>(c.env.DB, `SELECT count(*)::int AS n FROM business_outbox b JOIN billing_orders o ON o.id=b.object_id WHERE b.kind='payment_verify' AND o.buyer_id=? AND b.created_at > now() - interval '1 minute'`, [c.get("userId")]);
		if ((recent?.n || 0) >= 5) throw new AppError("核实支付过于频繁，请稍后再试", { status: 429, code: "VERIFY_RATE_LIMITED", details: { retryAfterSeconds: 60 } });
	}
	const cooldown = await queryOne<{ id: string }>(c.env.DB, `SELECT event_key AS id FROM business_outbox WHERE kind='payment_verify' AND object_id=? AND state IN ('PENDING','RUNNING') AND created_at > now() - interval '15 seconds' ORDER BY created_at DESC LIMIT 1`, [o.id]);
	if (cooldown) return { id: cooldown.id, state: "QUEUED", traceId: c.req.header("X-Trace-ID") || crypto.randomUUID() };
	const id = `verify:${o.id}:${crypto.randomUUID()}`;
	await execute(c.env.DB, `INSERT INTO business_outbox(event_key,kind,object_id,state,next_run_at,payload_json) VALUES(?, 'payment_verify', ?, 'PENDING', now(), ?::jsonb) ON CONFLICT DO NOTHING`, [id, o.id, JSON.stringify({ attemptId: options?.attemptId || null, source: options?.admin ? "ADMIN" : "ORDER" })]);
	return { id, state: "QUEUED", traceId: c.req.header("X-Trace-ID") || crypto.randomUUID() };
}

async function processVerifyEvent(env: WorkerEnv, eventKey: string, payload: { attemptId?: string }, gateway: PaymentGateway): Promise<string> {
	const c = workerContext(env);
	const outbox = await queryOne<{ object_id: string; attempts: number }>(env.DB, `SELECT object_id,attempts FROM business_outbox WHERE event_key=?`, [eventKey]);
	if (!outbox) return "MISSING_EVENT";
	const o = await queryOne<Order>(env.DB, `SELECT * FROM billing_orders WHERE id=?`, [outbox.object_id]);
	if (!o) return "ORDER_MISSING";
	if (o.pay_state === "PAID") return "ALREADY_PAID";
	const attempt = payload.attemptId
		? await queryOne<Attempt>(env.DB, `SELECT * FROM payment_attempts WHERE id=? AND order_id=?`, [payload.attemptId, o.id])
		: await queryOne<Attempt>(env.DB, `SELECT * FROM payment_attempts WHERE order_id=? ORDER BY created_at DESC LIMIT 1`, [o.id]);
	if (!attempt) return "NO_ATTEMPT";
	const cfg = await originalConfig(c, o);
	const result = await gateway.query(cfg.values.pid, cfg.key, { out_trade_no: attempt.out_trade_no });
	if (result.outcome !== "RESPONSE") return `UNKNOWN_${result.safeCode}`;
	const plan = planQueryPaid(o, attempt, cfg, result.data);
	if (plan.conflict) {
		await recordObservation(c, attempt.id, "QUERY", `CONFLICT:${plan.reason}`);
		return `CONFLICT:${plan.reason}`;
	}
	if (!plan.paid) {
		await recordObservation(c, attempt.id, "QUERY", plan.reason || "UNPAID");
		return plan.reason || "UNPAID";
	}
	const confirmed = await confirmPaid(env, { source: "QUERY", orderId: o.id, attemptId: attempt.id, tradeNo: plan.tradeNo!, amountFen: o.amount_fen, paidAt: plan.paidAt || null, timeSource: plan.paidAt ? "PROVIDER_ENDTIME" : "LOCAL_CONFIRMED" });
	return confirmed.duplicate ? "ALREADY_PAID" : "CONFIRMED";
}

/** 到期未付改 EXPIRED；仅从未签出的尝试释放原日预占。 */
export async function expireOverdueOrders(env: WorkerEnv, limit = 100): Promise<{ expired: number; released: number }> {
	const rows = await queryAll<{ id: string }>(env.DB, `SELECT id FROM billing_orders WHERE pay_state IN ('PENDING','PAYING') AND expires_at <= now() ORDER BY expires_at ASC LIMIT ?`, [Math.max(1, Math.min(500, limit))]);
	let expired = 0; let released = 0;
	for (const row of rows) {
		await env.DB.$transaction(async (tx) => {
			const o = await order(tx, row.id, undefined, true);
			if (o.pay_state === "PAID" || o.pay_state === "EXPIRED" || Date.parse(o.expires_at) > Date.now()) return;
			const attempts = await queryAll<Attempt>(tx, `SELECT * FROM payment_attempts WHERE order_id=? ORDER BY created_at DESC`, [o.id]);
			const dispatched = attempts.some(a => a.state === "DISPATCHING" || a.state === "PRESENTED" || a.state === "UNKNOWN" || a.state === "PAID");
			for (const a of attempts) {
				if (a.state === "DISPATCHING" && (!a.lease_until || Date.parse(a.lease_until) <= Date.now())) {
					await execute(tx, `UPDATE payment_attempts SET state='UNKNOWN',lease_until=NULL,next_run_at=now()+interval '5 minutes' WHERE id=? AND state='DISPATCHING'`, [a.id]);
				}
			}
			const canRelease = !dispatched;
			if (canRelease) {
				await execute(tx, `UPDATE payment_daily_limits SET reserved_fen=GREATEST(0,reserved_fen-?) WHERE environment=? AND merchant_ref=? AND business_day=?::date`, [o.amount_fen, o.environment, o.merchant_ref, o.limit_day]);
			}
			await execute(tx, `UPDATE billing_orders SET pay_state='EXPIRED',limit_state=?,revision=revision+1 WHERE id=?`, [canRelease ? "RELEASED" : "HELD", o.id]);
			expired += 1;
			if (canRelease) released += 1;
		});
	}
	return { expired, released };
}

async function fulfillOrder(env: WorkerEnv, orderId: string): Promise<boolean> {
	const nowIso = new Date().toISOString();
	return await env.DB.$transaction(async (tx) => {
		const o = await order(tx, orderId, undefined, true);
		if (o.pay_state !== "PAID") return false;
		const primary = await queryOne<PaymentTransaction>(tx, `SELECT * FROM payment_transactions WHERE order_id=? AND is_primary=true`, [o.id]);
		if (!primary) return false;
		const rows = await queryAll<Fulfillment>(tx, `SELECT * FROM order_fulfillments WHERE order_id=? ORDER BY benefit_key,period FOR UPDATE`, [o.id]);
		if (!rows.length) return false;
		if (o.refund_state === "REFUNDED" || o.refund_state === "HELD" || o.refund_state === "REFUND_SUBMITTING" || o.refund_state === "REFUND_UNKNOWN") {
			await execute(tx, `UPDATE order_fulfillments SET state=CASE WHEN state='FULFILLED' THEN state ELSE 'BLOCKED' END,next_run_at=NULL WHERE order_id=? AND state='PENDING'`, [o.id]);
			await execute(tx, `UPDATE billing_orders SET fulfillment_state=CASE WHEN fulfillment_state='FULFILLED' THEN fulfillment_state ELSE 'BLOCKED' END WHERE id=?`, [o.id]);
			return false;
		}
		if (rows.every(r => r.state === "FULFILLED")) {
			await execute(tx, `UPDATE billing_orders SET fulfillment_state='FULFILLED',credited_at=COALESCE(credited_at,?::timestamptz) WHERE id=?`, [nowIso, o.id]);
			return true;
		}
		const snapshot = o.snapshot as { validDays?: number };
		const paidAt = Date.parse(o.paid_at || o.created_at);
		const expiresAt = snapshot.validDays && Number.isFinite(paidAt) ? new Date(paidAt + snapshot.validDays * 86_400_000).toISOString() : null;
		for (const row of rows) {
			if (row.state === "FULFILLED") continue;
			if (row.state !== "PENDING") return false;
			if (row.benefit_key === "MEMBER") {
				const benefits = ((snapshot as unknown as { benefits?: Record<string, unknown> }).benefits || {}) as Record<string, unknown>;
				const tz = String(benefits.timezone || "Asia/Shanghai");
				const months = cycleMonths(String(benefits.billingCycle || "monthly"));
				const startAt = new Date(paidAt);
				const anchorLocal = formatLocalAnchor(startAt, tz);
				const endAt = periodEnd(anchorLocal, months, tz);
				const existing = await queryOne<{ id: string }>(tx, `SELECT id FROM subscriptions WHERE billing_order_id=?`, [o.id]);
				let subscriptionId = existing?.id;
				if (!subscriptionId) {
					subscriptionId = crypto.randomUUID();
					const nextAt = months > 1 ? nthPeriodStart(anchorLocal, 1, tz).toISOString() : null;
					await execute(tx, `INSERT INTO subscriptions(id,owner_id,plan_code,status,start_at,end_at,duration_days,daily_limit,billing_team_id,billing_cycle,monthly_credits,daily_gift_credits,concurrency_limit,capacity_label,credit_grant_count,credit_grants_issued,next_credit_grant_at,timezone,created_at,updated_at,canceled_at,billing_order_id,anchor_local,grant_paused) VALUES(?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,NULL,?,?,false)`, [subscriptionId, o.buyer_id, `membership:${o.product_id}:${o.id}`, startAt.toISOString(), endAt.toISOString(), deriveDurationDays(startAt, endAt), Number(benefits.dailyGiftCredits || 0), o.wallet_team_id, String(benefits.billingCycle || "monthly"), Number(benefits.monthlyCredits || 0), Number(benefits.dailyGiftCredits || 0), Number(benefits.concurrencyLimit || 1), String(benefits.capacityLabel || ""), months, nextAt, tz, nowIso, nowIso, o.id, anchorLocal]);
				}
				await grantInitialMembershipCredits(tx, {
					subscriptionId, ownerId: o.buyer_id, teamId: o.wallet_team_id,
					monthlyCredits: Number(benefits.monthlyCredits || 0), dailyGiftCredits: Number(benefits.dailyGiftCredits || 0), timezone: tz,
				}, startAt);
				await execute(tx, `UPDATE order_fulfillments SET state='FULFILLED',subscription_id=?,safe_code=NULL,next_run_at=NULL,lease_until=NULL WHERE id=?`, [subscriptionId, row.id]);
				continue;
			}
			const sourceType = `purchase_${row.benefit_key.toLowerCase()}`;
			const taskId = `pay:${o.id}:${row.benefit_key}:${row.period}`;
			const result = await grantTeamCreditsInTransaction(tx, {
				teamId: o.wallet_team_id,
				entryType: "topup",
				amount: row.credits,
				taskId,
				taskKind: sourceType,
				sourceType,
				sourceKey: taskId,
				actorUserId: o.buyer_id,
				note: `order:${o.id}`,
				nowIso,
				expiresAt,
			});
			const batch = await queryOne<{ id: string }>(tx, `SELECT id FROM team_credit_batches WHERE team_id=? AND source_type=? AND source_key=?`, [o.wallet_team_id, sourceType, taskId]);
			if (!batch) throw new Error("fulfillment batch missing");
			await execute(tx, `UPDATE order_fulfillments SET state='FULFILLED',ledger_id=?,batch_id=?,safe_code=NULL,next_run_at=NULL,lease_until=NULL WHERE id=?`, [result.ledgerEntryId, batch.id, row.id]);
			await execute(tx, `INSERT INTO credit_origins(batch_id,fulfillment_id,operation_id) VALUES(?,?,?) ON CONFLICT(batch_id) DO NOTHING`, [batch.id, row.id, taskId]);
			await execute(tx, `INSERT INTO credit_events(operation_id,team_id,ledger_id,beneficiary_id,delta_credits,cause) VALUES(?,?,?,?,?,?) ON CONFLICT(operation_id) DO NOTHING`, [`evt:${taskId}`, o.wallet_team_id, result.ledgerEntryId, o.buyer_id, row.credits, sourceType]);
		}
		const pending = await queryOne<{ n: number }>(tx, `SELECT count(*)::int AS n FROM order_fulfillments WHERE order_id=? AND state <> 'FULFILLED'`, [o.id]);
		if (Number(pending?.n || 0) > 0) return false;
		await execute(tx, `UPDATE billing_orders SET fulfillment_state='FULFILLED',credited_at=COALESCE(credited_at,?::timestamptz),revision=revision+1 WHERE id=?`, [nowIso, o.id]);
		const isMember = (o.snapshot as { kind?: string }).kind === "MEMBER";
		await execute(tx, `INSERT INTO user_notifications(id,user_id,type,title,body,action_url,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, [`pay:${o.id}`, o.buyer_id, "billing_credit", isMember ? "会员已开通" : "积分已到账", isMember ? `${o.snapshot.name} 权益已生效` : `${o.snapshot.name} 的 ${Number((o.snapshot as { baseCredits?: number }).baseCredits || 0) + Number((o.snapshot as { bonusCredits?: number }).bonusCredits || 0)} 积分已到账`, "/", JSON.stringify({ orderId: o.id }), nowIso]);
		return true;
	});
}

export async function processPendingFulfillments(env: WorkerEnv, options?: { limit?: number }): Promise<{ scanned: number; fulfilled: number; failed: number }> {
	const limit = Math.max(1, Math.min(100, options?.limit ?? 20));
	const rows = await queryAll<{ order_id: string }>(env.DB, `SELECT DISTINCT order_id FROM order_fulfillments WHERE state='PENDING' AND (next_run_at IS NULL OR next_run_at <= now()) ORDER BY order_id LIMIT ?`, [limit]);
	let fulfilled = 0; let failed = 0;
	for (const row of rows) {
		try {
			if (await fulfillOrder(env, row.order_id)) fulfilled += 1;
		} catch {
			failed += 1;
			await env.DB.$transaction(async (tx) => {
				await execute(tx, `UPDATE order_fulfillments SET attempts=attempts+1,next_run_at=now() + (ARRAY[5,15,30,120,600,600][LEAST(attempts,5)] || ' seconds')::interval,safe_code='FULFILLMENT_FAILED',state=CASE WHEN attempts+1>=6 THEN 'ERROR' ELSE state END WHERE order_id=? AND state='PENDING'`, [row.order_id]);
				await execute(tx, `UPDATE billing_orders SET fulfillment_state=CASE WHEN EXISTS (SELECT 1 FROM order_fulfillments WHERE order_id=? AND state='ERROR') THEN 'ERROR' ELSE fulfillment_state END WHERE id=? AND fulfillment_state='PENDING'`, [row.order_id, row.order_id]);
			});
		}
	}
	return { scanned: rows.length, fulfilled, failed };
}

async function claimOutboxEvent(env: WorkerEnv): Promise<{ event_key: string; kind: string; object_id: string; attempts: number; payload_json: unknown } | null> {
	return await env.DB.$transaction(async (tx) => {
		const row = await queryOne<{ event_key: string; kind: string; object_id: string; attempts: number; payload_json: unknown }>(tx, `SELECT event_key,kind,object_id,attempts,payload_json FROM business_outbox WHERE state='PENDING' AND next_run_at <= now() AND kind='payment_verify' AND (lease_until IS NULL OR lease_until <= now()) ORDER BY next_run_at ASC,event_key ASC LIMIT 1 FOR UPDATE SKIP LOCKED`);
		if (!row) return null;
		await execute(tx, `UPDATE business_outbox SET state='RUNNING',lease_until=now()+interval '60 seconds',claim_version=claim_version+1,attempts=attempts+1 WHERE event_key=?`, [row.event_key]);
		return row;
	});
}

async function processPaymentOutbox(env: WorkerEnv, options?: { gateway?: PaymentGateway; limit?: number }): Promise<{ scanned: number; done: number; pending: number; errors: number }> {
	const gateway = options?.gateway || new ZpayGateway();
	const limit = Math.max(1, Math.min(50, options?.limit ?? 10));
	let scanned = 0; let done = 0; let pending = 0; let errors = 0;
	for (let i = 0; i < limit; i += 1) {
		const event = await claimOutboxEvent(env);
		if (!event) break;
		scanned += 1;
		const payload = (event.payload_json && typeof event.payload_json === "object" ? event.payload_json : {}) as { attemptId?: string };
		try {
			const outcome = await processVerifyEvent(env, event.event_key, payload, gateway);
			const retryable = outcome.startsWith("UNKNOWN_") && event.attempts < 5;
			if (retryable) {
				const delaySeconds = Math.min(600, 15 * 2 ** Math.max(0, event.attempts - 1));
				await execute(env.DB, `UPDATE business_outbox SET state='PENDING',next_run_at=now() + (? || ' seconds')::interval,lease_until=NULL,safe_code=? WHERE event_key=?`, [delaySeconds, outcome.slice(0, 60), event.event_key]);
				pending += 1;
			} else {
				await execute(env.DB, `UPDATE business_outbox SET state='DONE',lease_until=NULL,safe_code=? WHERE event_key=?`, [outcome.slice(0, 60), event.event_key]);
				done += 1;
			}
		} catch (err) {
			errors += 1;
			const code = err instanceof AppError ? err.code : "INTERNAL_ERROR";
			if (event.attempts < 5) {
				await execute(env.DB, `UPDATE business_outbox SET state='PENDING',next_run_at=now()+interval '30 seconds',lease_until=NULL,safe_code=? WHERE event_key=?`, [code, event.event_key]).catch(() => undefined);
				pending += 1;
			} else {
				await execute(env.DB, `UPDATE business_outbox SET state='DONE',lease_until=NULL,safe_code=? WHERE event_key=?`, [code, event.event_key]).catch(() => undefined);
				done += 1;
			}
		}
	}
	return { scanned, done, pending, errors };
}

/** 定时驱动：到期改态、查单待办与履约发分。 */
export async function runCommercialWorker(env: WorkerEnv, options?: { gateway?: PaymentGateway; limit?: number }): Promise<{ expired: number; released: number; outbox: Awaited<ReturnType<typeof processPaymentOutbox>>; fulfillment: Awaited<ReturnType<typeof processPendingFulfillments>>; staleRefunds: number; reconciliation: { processed: number; failed: number } }> {
	const expiry = await expireOverdueOrders(env);
	const outbox = await processPaymentOutbox(env, options);
	const fulfillment = await processPendingFulfillments(env, { limit: options?.limit });
	const { recoverStaleRefundSubmissions } = await import("./refund.service");
	const staleRefunds = await recoverStaleRefundSubmissions(env);
	const { processReconciliationRuns } = await import("./reconciliation.service");
	const reconciliation = await processReconciliationRuns(env, { gateway: options?.gateway, limit: 2 });
	return { ...expiry, outbox, fulfillment, staleRefunds, reconciliation };
}

export async function retryFulfillment(env: Pick<AppContext, "env">, orderId: string): Promise<{ state: string }> {
	return await env.env.DB.$transaction(async (tx) => {
		const o = await order(tx, orderId, undefined, true);
		if (o.fulfillment_state !== "ERROR") fail("FULFILLMENT_NOT_RETRYABLE", "仅失败待重试的履约可重试", 409);
		if (o.pay_state !== "PAID") fail("ORDER_NOT_PAID", "订单尚未支付", 409);
		if (o.refund_state === "REFUNDED" || o.refund_state === "REFUND_REQUESTED") fail("ORDER_REFUNDING", "退款处理中不可重试发分", 409);
		await execute(tx, `UPDATE order_fulfillments SET state='PENDING',attempts=0,next_run_at=now(),safe_code=NULL WHERE order_id=? AND state IN ('ERROR','PENDING')`, [orderId]);
		await execute(tx, `UPDATE billing_orders SET fulfillment_state='PENDING',revision=revision+1 WHERE id=?`, [orderId]);
		return { state: "PENDING" };
	});
}

export { parseZpayTime };

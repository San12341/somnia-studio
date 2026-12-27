import { z } from "zod";
import type { AppContext, WorkerEnv } from "../../types";
import { execute, executeWithChanges, queryAll, queryOne } from "../../db/db";
import { audit, confirm, fail, once, onceWithStatus, preview, type Confirmation } from "./security";
import { order, orderDto, originalConfig, type Order } from "./orders.service";
import type { PaymentTransaction } from "./payments.service";
import { fenToYuan, protocolEnum } from "./zpay-protocol";
import { ZpayGateway, type PaymentGateway } from "./zpay-gateway";

export type RefundRow = {
	id: string; refund_no: string; transaction_id: string; amount_fen: number; request_key: string; reason: string;
	state: string; previous_id: string | null; hold_key: string | null; dispatch_id: string | null;
	submitted_at: string | null; confirmed_at: string | null; evidence_ref: string | null; checked_at: string | null;
	shortfall_credits: number; revision: number; created_at: string;
};
type BatchRow = { id: string; team_id: string; source_type: string; source_key: string; original_amount: number; remaining_amount: number; reserved_amount: number; expires_at: string | null; granted_at: string; created_at: string; updated_at: string };
type HoldPlan = { batchId: string; credits: number; expiresAt: string | null };
type Recoverability = { primary: boolean; recoverable: boolean; shortfallCredits: number; holds: HoldPlan[]; orderId: string; transaction: PaymentTransaction };

const ACTIVE_REFUND_STATES = ["REQUESTED", "HELD", "REFUND_SUBMITTING", "REFUND_UNKNOWN", "REFUNDED"] as const;

export async function refundRow(db: Parameters<typeof queryOne>[0], id: string): Promise<RefundRow> {
	const row = await queryOne<RefundRow>(db, `SELECT * FROM billing_refunds WHERE id=?`, [id]);
	if (!row) fail("REFUND_NOT_FOUND", "退款记录不存在", 404);
	return row;
}

/** 按订单 → 交易 → 退款的固定顺序加锁。 */
async function lockRefund(tx: Parameters<typeof queryOne>[0], id: string) {
	const probe = await queryOne<{ transaction_id: string }>(tx, `SELECT transaction_id FROM billing_refunds WHERE id=?`, [id]);
	if (!probe) fail("REFUND_NOT_FOUND", "退款记录不存在", 404);
	const probeTx = await queryOne<{ order_id: string }>(tx, `SELECT order_id FROM payment_transactions WHERE id=?`, [probe.transaction_id]);
	if (!probeTx) fail("TRANSACTION_NOT_FOUND", "原交易不存在", 404);
	const o = await order(tx, probeTx.order_id, undefined, true);
	const transaction = await queryOne<PaymentTransaction>(tx, `SELECT * FROM payment_transactions WHERE id=? FOR UPDATE`, [probe.transaction_id]);
	const refund = await queryOne<RefundRow>(tx, `SELECT * FROM billing_refunds WHERE id=? FOR UPDATE`, [id]);
	if (!transaction || !refund) fail("REFUND_NOT_FOUND", "退款记录不存在", 404);
	return { order: o, transaction, refund };
}

export async function recoverability(tx: Parameters<typeof queryOne>[0], transactionId: string): Promise<Recoverability> {
	const transaction = await queryOne<PaymentTransaction>(tx, `SELECT * FROM payment_transactions WHERE id=?`, [transactionId]);
	if (!transaction) fail("TRANSACTION_NOT_FOUND", "原交易不存在", 404);
	if (!transaction.is_primary) {
		return { primary: false, recoverable: true, shortfallCredits: 0, holds: [], orderId: transaction.order_id, transaction };
	}
	const o = await order(tx, transaction.order_id);
	const fulfillments = await queryAll<{ id: string; benefit_key: string; credits: number }>(tx, `SELECT id,benefit_key,credits FROM order_fulfillments WHERE order_id=? AND credits>0 ORDER BY benefit_key,period`, [o.id]);
	const snapshot = o.snapshot as { baseCredits?: number; bonusCredits?: number };
	const expectedTotal = Number(snapshot.baseCredits || 0) + Number(snapshot.bonusCredits || 0);
	if (!fulfillments.length) {
		return { primary: true, recoverable: false, shortfallCredits: Math.max(1, expectedTotal), holds: [], orderId: o.id, transaction };
	}
	let shortfall = 0;
	const holds: HoldPlan[] = [];
	for (const f of fulfillments) {
		const origins = await queryAll<BatchRow>(tx, `SELECT b.* FROM credit_origins co JOIN team_credit_batches b ON b.id=co.batch_id WHERE co.fulfillment_id=? ORDER BY b.expires_at ASC NULLS LAST,b.granted_at ASC,b.id ASC`, [f.id]);
		if (!origins.length || origins.reduce((sum, b) => sum + b.original_amount, 0) !== f.credits) {
			shortfall += f.credits;
			continue;
		}
		// 同源补偿批次（原扣减分摊指向本单来源批次）一并计入可收回权益。
		const related = new Map<string, BatchRow>();
		for (const b of origins) related.set(b.id, b);
		let frontier = origins.map(b => b.id);
		for (let depth = 0; depth < 8 && frontier.length; depth += 1) {
			const comps = await queryAll<BatchRow>(tx, `SELECT DISTINCT b.* FROM credit_origins co JOIN team_credit_allocations ca ON ca.id=co.parent_allocation_id JOIN team_credit_batches b ON b.id=co.batch_id WHERE ca.batch_id IN (${frontier.map(() => "?").join(",")})`, frontier);
			const next: string[] = [];
			for (const b of comps) if (!related.has(b.id)) { related.set(b.id, b); next.push(b.id); }
			frontier = next;
		}
		const batches = [...related.values()].sort((a, b) => (a.expires_at ?? "").localeCompare(b.expires_at ?? "") || a.granted_at.localeCompare(b.granted_at) || a.id.localeCompare(b.id));
		const available = batches.reduce((sum, b) => sum + Math.max(0, b.remaining_amount - b.reserved_amount), 0);
		if (available < f.credits) {
			shortfall += f.credits - available;
			continue;
		}
		if (available > f.credits) fail("CREDIT_INCONSISTENT", "退款批次的可用积分与原授予不一致", 409);
		for (const b of batches) {
			const usable = Math.max(0, b.remaining_amount - b.reserved_amount);
			if (usable > 0) holds.push({ batchId: b.id, credits: usable, expiresAt: b.expires_at });
		}
	}
	return { primary: true, recoverable: shortfall === 0, shortfallCredits: shortfall, holds, orderId: o.id, transaction };
}

async function lockTeamAndBatches(tx: Parameters<typeof queryOne>[0], teamId: string) {
	const team = await queryOne<{ id: string; credits: number; credits_frozen: number }>(tx, `SELECT id,credits,credits_frozen FROM teams WHERE id=? FOR UPDATE`, [teamId]);
	if (!team) fail("WALLET_UNAVAILABLE", "个人钱包不可用", 409);
	const batches = await queryAll<BatchRow>(tx, `SELECT * FROM team_credit_batches WHERE team_id=? ORDER BY expires_at ASC NULLS LAST,granted_at ASC,id ASC FOR UPDATE`, [teamId]);
	const remainingTotal = batches.reduce((sum, b) => sum + b.remaining_amount, 0);
	const reservedTotal = batches.reduce((sum, b) => sum + b.reserved_amount, 0);
	if (remainingTotal !== team.credits || reservedTotal !== team.credits_frozen) fail("CREDIT_INCONSISTENT", "钱包批次汇总与团队余额不一致", 503);
	return { team, batches };
}

async function reserveForRefund(tx: Parameters<typeof queryOne>[0], c: AppContext, refund: RefundRow, o: Order, transaction: PaymentTransaction) {
	const rec = await recoverability(tx, transaction.id);
	if (!rec.recoverable) fail("REFUND_NOT_RECOVERABLE", "原权益已消耗或在途，无法整单退回", 409);
	const holds = rec.holds;
	if (!holds.length) return { reserveLedgerId: null, totalCredits: 0, holds };
	await lockTeamAndBatches(tx, o.wallet_team_id);
	for (const hold of holds) {
		const batch = await queryOne<BatchRow>(tx, `SELECT * FROM team_credit_batches WHERE id=? AND team_id=? FOR UPDATE`, [hold.batchId, o.wallet_team_id]);
		if (!batch || batch.remaining_amount - batch.reserved_amount < hold.credits) fail("REFUND_NOT_RECOVERABLE", "原权益已变化，请重新预览", 409);
	}
	const totalCredits = holds.reduce((sum, h) => sum + h.credits, 0);
	const nowIso = new Date().toISOString();
	const taskId = `refund:${refund.refund_no}`;
	const reserveLedgerId = crypto.randomUUID();
	await execute(tx, `INSERT INTO team_credit_ledger(id,team_id,entry_type,amount,task_id,task_kind,actor_user_id,note,created_at) VALUES(?,?,'reserve',?,?,'payment_refund',?,?,?)`, [reserveLedgerId, o.wallet_team_id, totalCredits, taskId, c.get("userId") || null, `refund:${refund.id}`, nowIso]);
	for (const [index, hold] of holds.entries()) {
		const changed = await executeWithChanges(tx, `UPDATE team_credit_batches SET reserved_amount=reserved_amount+?,updated_at=? WHERE id=? AND remaining_amount>=reserved_amount+?`, [hold.credits, nowIso, hold.batchId, hold.credits]);
		if (changed !== 1) fail("REFUND_NOT_RECOVERABLE", "批次冻结失败，请重新预览", 409);
		await execute(tx, `INSERT INTO team_credit_allocations(id,team_id,ledger_entry_id,batch_id,priority,amount,expired_amount,created_at) VALUES(?,?,?,?,?,?,0,?)`, [crypto.randomUUID(), o.wallet_team_id, reserveLedgerId, hold.batchId, index, hold.credits, nowIso]);
		await execute(tx, `INSERT INTO refund_holds(refund_id,batch_id,credits,reserve_id) VALUES(?,?,?,?)`, [refund.id, hold.batchId, hold.credits, reserveLedgerId]);
	}
	const frozen = await executeWithChanges(tx, `UPDATE teams SET credits_frozen=credits_frozen+?,updated_at=? WHERE id=? AND credits_frozen+?<=credits`, [totalCredits, nowIso, o.wallet_team_id, totalCredits]);
	if (frozen !== 1) fail("CREDIT_INCONSISTENT", "钱包冻结超出余额", 503);
	return { reserveLedgerId, totalCredits, holds };
}

async function settleRefundHolds(tx: Parameters<typeof queryOne>[0], c: AppContext, refund: RefundRow, o: Order, transaction: PaymentTransaction, decision: "REFUNDED" | "REFUND_FAILED") {
	const holds = await queryAll<{ batch_id: string; credits: number; reserve_id: string }>(tx, `SELECT batch_id,credits,reserve_id FROM refund_holds WHERE refund_id=?`, [refund.id]);
	if (transaction.is_primary && !holds.length && decision === "REFUNDED") fail("REFUND_HOLDS_MISSING", "退款冻结记录缺失", 409);
	if (holds.length) {
		if (!transaction.is_primary) fail("REFUND_HOLDS_UNEXPECTED", "额外交易不应冻结积分", 409);
		await lockTeamAndBatches(tx, o.wallet_team_id);
		for (const hold of holds) await queryOne<BatchRow>(tx, `SELECT * FROM team_credit_batches WHERE id=? FOR UPDATE`, [hold.batch_id]);
		const totalCredits = holds.reduce((sum, h) => sum + h.credits, 0);
		const nowIso = new Date().toISOString();
		const entryType = decision === "REFUNDED" ? "deduct" : "release";
		const taskId = `refund:${refund.refund_no}`;
		const ledgerId = crypto.randomUUID();
		await execute(tx, `INSERT INTO team_credit_ledger(id,team_id,entry_type,amount,task_id,task_kind,actor_user_id,note,created_at) VALUES(?,?,?,?,?,'payment_refund',?,?,?)`, [ledgerId, o.wallet_team_id, entryType, totalCredits, taskId, c.get("userId") || null, `refund:${refund.id}`, nowIso]);
		for (const [index, hold] of holds.entries()) {
			const updated = decision === "REFUNDED"
				? await executeWithChanges(tx, `UPDATE team_credit_batches SET reserved_amount=reserved_amount-?,remaining_amount=remaining_amount-?,updated_at=? WHERE id=? AND reserved_amount>=? AND remaining_amount>=?`, [hold.credits, hold.credits, nowIso, hold.batch_id, hold.credits, hold.credits])
				: await executeWithChanges(tx, `UPDATE team_credit_batches SET reserved_amount=reserved_amount-?,updated_at=? WHERE id=? AND reserved_amount>=?`, [hold.credits, nowIso, hold.batch_id, hold.credits]);
			if (updated !== 1) fail("REFUND_HOLDS_INCONSISTENT", "退款冻结批次状态异常", 503);
			await execute(tx, `INSERT INTO team_credit_allocations(id,team_id,ledger_entry_id,batch_id,priority,amount,expired_amount,created_at) VALUES(?,?,?,?,?,?,0,?)`, [crypto.randomUUID(), o.wallet_team_id, ledgerId, hold.batch_id, index, hold.credits, nowIso]);
			await execute(tx, `UPDATE refund_holds SET settlement_id=? WHERE refund_id=? AND batch_id=?`, [ledgerId, refund.id, hold.batch_id]);
		}
		const teamUpdate = decision === "REFUNDED"
			? await executeWithChanges(tx, `UPDATE teams SET credits=credits-?,credits_frozen=credits_frozen-?,updated_at=? WHERE id=? AND credits>=? AND credits_frozen>=?`, [totalCredits, totalCredits, nowIso, o.wallet_team_id, totalCredits, totalCredits])
			: await executeWithChanges(tx, `UPDATE teams SET credits_frozen=credits_frozen-?,updated_at=? WHERE id=? AND credits_frozen>=?`, [totalCredits, nowIso, o.wallet_team_id, totalCredits]);
		if (teamUpdate !== 1) fail("CREDIT_INCONSISTENT", "团队余额与退款冻结不一致", 503);
		await execute(tx, `INSERT INTO credit_events(operation_id,team_id,ledger_id,beneficiary_id,delta_credits,cause) VALUES(?,?,?,?,?,?) ON CONFLICT(operation_id) DO NOTHING`, [`refund:${refund.refund_no}:${decision}`, o.wallet_team_id, ledgerId, o.buyer_id, decision === "REFUNDED" ? -totalCredits : 0, decision === "REFUNDED" ? "payment_refund" : "payment_refund_release"]);
	}
}

async function notifyRefund(tx: Parameters<typeof queryOne>[0], o: Order, refund: RefundRow, title: string, body: string) {
	await execute(tx, `INSERT INTO user_notifications(id,user_id,type,title,body,action_url,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, [`refund:${refund.id}`, o.buyer_id, "billing_refund", title, body, "/", JSON.stringify({ refundId: refund.id, orderId: o.id }), new Date().toISOString()]);
}

function newRefundNo(): string {
	return `RF${crypto.randomUUID().replace(/-/g, "").slice(0, 26).toUpperCase()}`;
}

export async function createUserRefundRequest(c: AppContext, orderId: string, raw: unknown) {
	const input = z.object({ reason: z.string().trim().min(1).max(500) }).strict().parse(raw);
	const buyer = c.get("userId");
	return await c.env.DB.$transaction(async tx => once(tx, c, `refund.request:${orderId}`, { orderId, ...input }, async () => {
		const o = await order(tx, orderId, buyer!, true);
		if (o.pay_state !== "PAID") fail("ORDER_NOT_PAID", "仅已支付订单可申请退款", 409);
		const transaction = await queryOne<PaymentTransaction>(tx, `SELECT * FROM payment_transactions WHERE order_id=? AND is_primary=true FOR UPDATE`, [o.id]);
		if (!transaction) fail("TRANSACTION_NOT_FOUND", "未找到主收款记录", 409);
		const active = await queryOne<RefundRow>(tx, `SELECT * FROM billing_refunds WHERE transaction_id=? AND state = ANY(?::text[])`, [transaction.id, ACTIVE_REFUND_STATES]);
		if (active) fail("REFUND_ALREADY_EXISTS", "该订单已有退款记录", 409);
		const rec = await recoverability(tx, transaction.id);
		if (!rec.recoverable) fail("REFUND_NOT_RECOVERABLE", "订单积分已消耗或在途，暂不能整单原路退款", 422);
		const id = crypto.randomUUID();
		const refundNo = newRefundNo();
		const requestKey = c.req.header("Idempotency-Key") || id;
		await execute(tx, `INSERT INTO billing_refunds(id,refund_no,transaction_id,amount_fen,request_key,reason,state) VALUES(?,?,?,?,?,?,'REQUESTED')`, [id, refundNo, transaction.id, transaction.amount_fen, requestKey, input.reason]);
		await execute(tx, `UPDATE billing_orders SET refund_state='REQUESTED',revision=revision+1 WHERE id=?`, [o.id]);
		const updated = await order(tx, o.id);
		return { id, refundNo, state: "REQUESTED", amountFen: transaction.amount_fen, order: orderDto(updated) };
	}));
}

export async function createAdminRefund(c: AppContext, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const transactionId = z.string().min(1).max(120).parse(body.transactionId);
	const confirmPayload = { transactionId };
	return await c.env.DB.$transaction(async tx => once(tx, c, "refund.create", body, async () => {
		const transaction = await queryOne<PaymentTransaction>(tx, `SELECT * FROM payment_transactions WHERE id=? FOR UPDATE`, [transactionId]);
		if (!transaction) fail("TRANSACTION_NOT_FOUND", "原交易不存在", 404);
		confirm(c, "refund.create", transactionId, 0, confirmPayload, body as unknown as Confirmation);
		const reason = String(body.reason || "").trim();
		const active = await queryOne<RefundRow>(tx, `SELECT * FROM billing_refunds WHERE transaction_id=? AND state = ANY(?::text[])`, [transaction.id, ACTIVE_REFUND_STATES]);
		if (active) fail("REFUND_ALREADY_EXISTS", "该交易已有有效退款记录", 409);
		const rec = await recoverability(tx, transaction.id);
		if (!rec.recoverable) fail("REFUND_NOT_RECOVERABLE", "原权益已消耗或在途，无法整单退回", 422);
		const id = crypto.randomUUID();
		const refundNo = newRefundNo();
		const requestKey = c.req.header("Idempotency-Key") || id;
		await execute(tx, `INSERT INTO billing_refunds(id,refund_no,transaction_id,amount_fen,request_key,reason,state) VALUES(?,?,?,?,?,?,'REQUESTED')`, [id, refundNo, transaction.id, transaction.amount_fen, requestKey, reason]);
		let updatedOrder = null;
		if (transaction.is_primary) {
			const o = await order(tx, transaction.order_id, undefined, true);
			await execute(tx, `UPDATE billing_orders SET refund_state='REQUESTED',revision=revision+1 WHERE id=?`, [o.id]);
			updatedOrder = await order(tx, o.id);
		}
		await audit(tx, c, "refund.create", id, reason, { refundState: transaction.is_primary ? "NONE" : null }, { state: "REQUESTED", transactionId: transaction.id, amountFen: transaction.amount_fen });
		return { id, refundNo, state: "REQUESTED", amountFen: transaction.amount_fen, order: updatedOrder ? orderDto(updatedOrder) : null };
	}));
}

export async function previewRefund(c: AppContext, id: string) {
	const refund = await refundRow(c.env.DB, id);
	if (refund.state !== "REQUESTED") fail("REFUND_STATE_CONFLICT", "仅待确认退款申请可预览提交", 409);
	const rec = await recoverability(c.env.DB, refund.transaction_id);
	const impact = { refundId: refund.id, refundNo: refund.refund_no, amountFen: refund.amount_fen, recoverable: rec.recoverable, shortfallCredits: rec.shortfallCredits, holds: rec.holds, state: "REFUND_SUBMITTING" };
	const p = preview(c, "refund.submit", refund.id, refund.revision, { refundId: refund.id }, impact);
	return { ...impact, revision: refund.revision, previewId: p.previewId, expiresAt: p.expiresAt };
}

export async function submitRefund(c: AppContext, id: string, raw: unknown, gateway: PaymentGateway = new ZpayGateway()) {
	const body = (raw || {}) as Record<string, unknown>;
	const payload = { refundId: id };
	const phase = await c.env.DB.$transaction(async tx => onceWithStatus(tx, c, `refund.submit:${id}`, payload, async () => {
		const { refund, transaction, order: o } = await lockRefund(tx, id);
		confirm(c, "refund.submit", id, refund.revision, payload, body as unknown as Confirmation);
		if (refund.state !== "REQUESTED") fail("REFUND_STATE_CONFLICT", "退款申请当前不可提交", 409);
		const reserved = await reserveForRefund(tx, c, refund, o, transaction);
		const dispatchId = crypto.randomUUID();
		await execute(tx, `UPDATE billing_refunds SET state='REFUND_SUBMITTING',hold_key=?,dispatch_id=?,submitted_at=now(),revision=revision+1 WHERE id=?`, [reserved.reserveLedgerId, dispatchId, id]);
		if (transaction.is_primary) await execute(tx, `UPDATE billing_orders SET refund_state='REFUND_SUBMITTING',revision=revision+1 WHERE id=?`, [o.id]);
		await audit(tx, c, "refund.submit", id, String(body.reason || "").trim() || refund.reason, { state: refund.state }, { state: "REFUND_SUBMITTING", amountFen: refund.amount_fen, holds: reserved.holds.map(h => ({ batchId: h.batchId, credits: h.credits })) });
		return { refundId: id, refundNo: refund.refund_no, transactionId: transaction.id, orderId: o.id, tradeNo: transaction.trade_no, amountFen: refund.amount_fen, primary: transaction.is_primary, dispatchId };
	}));
	if (!phase.created) {
		const current = await refundRow(c.env.DB, id);
		const currentTx = await queryOne<{ order_id: string }>(c.env.DB, `SELECT order_id FROM payment_transactions WHERE id=?`, [current.transaction_id]);
		const currentOrder = await order(c.env.DB, currentTx!.order_id);
		return { id: current.id, refundNo: current.refund_no, state: current.state, amountFen: current.amount_fen, revision: current.revision, order: orderDto(currentOrder), alreadySubmitted: true };
	}
	const dispatch = phase.result;
	let gatewayAccepted = false;
	try {
		const o = await order(c.env.DB, dispatch.orderId);
		const cfg = await originalConfig(c, o);
		const outcome = await gateway.refund(cfg.values.pid, cfg.key, dispatch.tradeNo, fenToYuan(dispatch.amountFen));
		gatewayAccepted = outcome.outcome === "RESPONSE" && protocolEnum(outcome.data.code) === 1;
	} catch {
		gatewayAccepted = false;
	}
	const finalState = await c.env.DB.$transaction(async tx => {
		const { refund, transaction, order: o } = await lockRefund(tx, id);
		if (refund.state !== "REFUND_SUBMITTING") return { refund, o };
		if (!gatewayAccepted) {
			await execute(tx, `UPDATE billing_refunds SET state='REFUND_UNKNOWN',revision=revision+1 WHERE id=?`, [id]);
			if (transaction.is_primary) await execute(tx, `UPDATE billing_orders SET refund_state='REFUND_UNKNOWN',revision=revision+1 WHERE id=?`, [o.id]);
			await audit(tx, c, "refund.unknown", id, refund.reason, { state: "REFUND_SUBMITTING" }, { state: "REFUND_UNKNOWN", dispatchId: refund.dispatch_id });
			return { refund: await refundRow(tx, id), o };
		}
		await settleRefundHolds(tx, c, refund, o, transaction, "REFUNDED");
		await execute(tx, `UPDATE billing_refunds SET state='REFUNDED',confirmed_at=now(),evidence_ref=?,checked_at=now(),revision=revision+1 WHERE id=?`, [`gateway:${refund.dispatch_id}`, id]);
		if (transaction.is_primary) await execute(tx, `UPDATE billing_orders SET refund_state='REFUNDED',fulfillment_state=CASE WHEN fulfillment_state='FULFILLED' THEN 'REVERSED' ELSE fulfillment_state END,revision=revision+1 WHERE id=?`, [o.id]);
		await execute(tx, `UPDATE subscriptions SET grant_paused=true,status='canceled',canceled_at=COALESCE(canceled_at,?),updated_at=? WHERE billing_order_id=? AND status='active'`, [new Date().toISOString(), new Date().toISOString(), o.id]);
		await notifyRefund(tx, o, refund, "退款已原路退回", `订单 ${o.order_no} 的 ¥${fenToYuan(refund.amount_fen)} 已按原支付方式退回`);
		await audit(tx, c, "refund.confirmed", id, refund.reason, { state: "REFUND_SUBMITTING" }, { state: "REFUNDED", amountFen: refund.amount_fen, dispatchId: refund.dispatch_id });
		return { refund: await refundRow(tx, id), o };
	});
	const updatedOrder = await order(c.env.DB, finalState.o.id);
	return { id: finalState.refund.id, refundNo: finalState.refund.refund_no, state: finalState.refund.state, amountFen: finalState.refund.amount_fen, revision: finalState.refund.revision, order: orderDto(updatedOrder) };
}

export const resolveRefundSchema = z.object({
	decision: z.enum(["REFUNDED", "REFUND_FAILED"]),
	evidenceRef: z.string().trim().min(1).max(300),
	checkedAt: z.string().min(1).max(64),
	verifiedAmountFen: z.number().int().min(0).max(2_147_483_647).optional(),
}).strict();

export async function resolveRefund(c: AppContext, id: string, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const fields = { decision: body.decision, evidenceRef: body.evidenceRef, checkedAt: body.checkedAt, ...(body.verifiedAmountFen === undefined ? {} : { verifiedAmountFen: body.verifiedAmountFen }) };
	const payload = resolveRefundSchema.parse(fields);
	const checkedMs = Date.parse(payload.checkedAt);
	if (!Number.isFinite(checkedMs)) fail("CHECKED_AT_INVALID", "核实时间无效");
	const checkedIso = new Date(checkedMs).toISOString();
	return await c.env.DB.$transaction(async tx => once(tx, c, "refund.resolve", { refundId: id, ...payload }, async () => {
		const { refund, transaction, order: o } = await lockRefund(tx, id);
		confirm(c, "refund.resolve", id, refund.revision, payload, body as unknown as Confirmation);
		if (refund.state !== "REFUND_UNKNOWN") fail("REFUND_STATE_CONFLICT", "仅结果未知的退款可人工核实终态", 409);
		if (payload.decision === "REFUNDED") {
			if (payload.verifiedAmountFen !== transaction.amount_fen) fail("VERIFIED_AMOUNT_MISMATCH", "退款成功须核验原交易全额", 422);
		} else if (payload.verifiedAmountFen !== undefined && payload.verifiedAmountFen !== 0 && payload.verifiedAmountFen !== transaction.amount_fen) {
			fail("VERIFIED_AMOUNT_MISMATCH", "核验金额与原交易不一致", 422);
		}
		await settleRefundHolds(tx, c, refund, o, transaction, payload.decision);
		await execute(tx, `UPDATE billing_refunds SET state=?,confirmed_at=CASE WHEN ?='REFUNDED' THEN now() ELSE confirmed_at END,evidence_ref=?,checked_at=?::timestamptz,revision=revision+1 WHERE id=?`, [payload.decision, payload.decision, payload.evidenceRef, checkedIso, id]);
		if (transaction.is_primary) {
			await execute(tx, `UPDATE billing_orders SET refund_state=?,fulfillment_state=CASE WHEN ?='REFUNDED' AND fulfillment_state='FULFILLED' THEN 'REVERSED' ELSE fulfillment_state END,revision=revision+1 WHERE id=?`, [payload.decision, payload.decision, o.id]);
		}
		if (payload.decision === "REFUNDED") await execute(tx, `UPDATE subscriptions SET grant_paused=true,status='canceled',canceled_at=COALESCE(canceled_at,?),updated_at=? WHERE billing_order_id=? AND status='active'`, [new Date().toISOString(), new Date().toISOString(), o.id]);
		await notifyRefund(tx, o, refund, payload.decision === "REFUNDED" ? "退款已原路退回" : "退款未发生，冻结积分已恢复", payload.decision === "REFUNDED" ? `订单 ${o.order_no} 的退款已核实完成` : `订单 ${o.order_no} 的退款已核实未退回，积分冻结已解除`);
		await audit(tx, c, "refund.resolve", id, String(body.reason || "").trim() || refund.reason, { state: "REFUND_UNKNOWN" }, { state: payload.decision, evidenceRef: payload.evidenceRef, checkedAt: checkedIso, verifiedAmountFen: payload.verifiedAmountFen ?? null });
		const updated = await refundRow(tx, id);
		return { id: updated.id, refundNo: updated.refund_no, state: updated.state, amountFen: updated.amount_fen, revision: updated.revision, order: orderDto(await order(tx, o.id)) };
	}));
}

export async function rejectRefund(c: AppContext, id: string, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const payload = { refundId: id };
	return await c.env.DB.$transaction(async tx => once(tx, c, "refund.reject", { refundId: id, ...body }, async () => {
		const { refund, transaction, order: o } = await lockRefund(tx, id);
		confirm(c, "refund.reject", id, refund.revision, payload, body as unknown as Confirmation);
		if (refund.state !== "REQUESTED") fail("REFUND_STATE_CONFLICT", "仅待确认申请可拒绝", 409);
		await execute(tx, `UPDATE billing_refunds SET state='REJECTED',revision=revision+1 WHERE id=?`, [id]);
		if (transaction.is_primary) await execute(tx, `UPDATE billing_orders SET refund_state='NONE',revision=revision+1 WHERE id=?`, [o.id]);
		await audit(tx, c, "refund.reject", id, String(body.reason || "").trim() || refund.reason, { state: "REQUESTED" }, { state: "REJECTED" });
		return { id, refundNo: refund.refund_no, state: "REJECTED", revision: refund.revision + 1, order: orderDto(await order(tx, o.id)) };
	}));
}

export async function listAdminRefunds(c: AppContext) {
	const q = c.req.query();
	const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
	const where = ["1=1"];
	const bind: unknown[] = [];
	if (q.state) { where.push("r.state=?"); bind.push(q.state); }
	if (q.orderId) { where.push("t.order_id=?"); bind.push(q.orderId); }
	if (q.transactionId) { where.push("r.transaction_id=?"); bind.push(q.transactionId); }
	if (q.cursor) { where.push("(r.created_at,r.id) < (COALESCE((SELECT created_at FROM billing_refunds WHERE id=?), '-infinity'::timestamptz), ?)"); bind.push(q.cursor, q.cursor); }
	bind.push(limit);
	const rows = await queryAll<RefundRow & { order_id: string; order_no: string; buyer_id: string; trade_no: string; pay_type: string; is_primary: boolean }>(c.env.DB, `SELECT r.*, o.id AS order_id, o.order_no, o.buyer_id, t.trade_no, t.pay_type, t.is_primary FROM billing_refunds r JOIN payment_transactions t ON t.id=r.transaction_id JOIN billing_orders o ON o.id=t.order_id WHERE ${where.join(" AND ")} ORDER BY r.created_at DESC,r.id DESC LIMIT ?`, bind);
	return { items: rows.map(r => ({ id: r.id, refundNo: r.refund_no, orderId: r.order_id, orderNo: r.order_no, buyerId: r.buyer_id, transactionId: r.transaction_id, tradeNo: r.trade_no, amountFen: r.amount_fen, state: r.state, reason: r.reason, shortfallCredits: r.shortfall_credits, revision: r.revision, createdAt: r.created_at, submittedAt: r.submitted_at, confirmedAt: r.confirmed_at, evidenceRef: r.evidence_ref, checkedAt: r.checked_at })), nextCursor: rows.length === limit ? rows.at(-1)?.id : null };
}

export async function getAdminRefund(c: AppContext, id: string) {
	const refund = await refundRow(c.env.DB, id);
	const transaction = await queryOne<PaymentTransaction>(c.env.DB, `SELECT * FROM payment_transactions WHERE id=?`, [refund.transaction_id]);
	if (!transaction) fail("TRANSACTION_NOT_FOUND", "原交易不存在", 404);
	const o = await order(c.env.DB, transaction.order_id);
	const holds = await queryAll<{ batch_id: string; credits: number; reserve_id: string; settlement_id: string | null; source_type: string; source_key: string; original_amount: number; remaining_amount: number; reserved_amount: number }>(c.env.DB, `SELECT h.batch_id,h.credits,h.reserve_id,h.settlement_id,b.source_type,b.source_key,b.original_amount,b.remaining_amount,b.reserved_amount FROM refund_holds h JOIN team_credit_batches b ON b.id=h.batch_id WHERE h.refund_id=? ORDER BY h.batch_id`, [id]);
	const logs = await queryAll<{ id: string; occurred_at: string; action: string; object_id: string; before_safe: unknown; after_safe: unknown; reason: string; result: string }>(c.env.DB, `SELECT id,occurred_at,action,object_id,before_safe,after_safe,reason,result FROM admin_audit_logs WHERE object_id IN (?,?,?) ORDER BY occurred_at ASC,id ASC`, [refund.id, transaction.id, o.id]);
	const recover = refund.state === "REQUESTED" ? await recoverability(c.env.DB, refund.transaction_id).catch(() => null) : null;
	return {
		refund: { id: refund.id, refundNo: refund.refund_no, transactionId: refund.transaction_id, amountFen: refund.amount_fen, state: refund.state, reason: refund.reason, revision: refund.revision, createdAt: refund.created_at, submittedAt: refund.submitted_at, confirmedAt: refund.confirmed_at, evidenceRef: refund.evidence_ref, checkedAt: refund.checked_at, shortfallCredits: refund.shortfall_credits, dispatchId: refund.dispatch_id },
		transaction: { id: transaction.id, tradeNo: transaction.trade_no, amountFen: transaction.amount_fen, isPrimary: transaction.is_primary, paidAt: transaction.paid_at, confirmedAt: transaction.confirmed_at },
		order: orderDto(o),
		holds: holds.map(h => ({ batchId: h.batch_id, credits: h.credits, reserveId: h.reserve_id, settlementId: h.settlement_id, sourceType: h.source_type, sourceKey: h.source_key, originalAmount: h.original_amount, remainingAmount: h.remaining_amount, reservedAmount: h.reserved_amount })),
		recoverability: recover ? { recoverable: recover.recoverable, shortfallCredits: recover.shortfallCredits, holds: recover.holds } : null,
		actions: refund.state === "REQUESTED" ? ["PREVIEW", "SUBMIT", "REJECT"] : refund.state === "REFUND_UNKNOWN" ? ["RESOLVE"] : [],
		timeline: logs.map(l => ({ id: l.id, at: l.occurred_at, action: l.action, objectId: l.object_id, before: l.before_safe, after: l.after_safe, reason: l.reason, result: l.result })),
	};
}

export async function recoverStaleRefundSubmissions(env: WorkerEnv, limit = 50): Promise<number> {
	const rows = await queryAll<{ id: string }>(env.DB, `SELECT id FROM billing_refunds WHERE state='REFUND_SUBMITTING' AND submitted_at <= now() - interval '60 seconds' ORDER BY submitted_at ASC LIMIT ?`, [limit]);
	let count = 0;
	for (const row of rows) {
		await env.DB.$transaction(async tx => {
			const { refund, transaction, order: o } = await lockRefund(tx, row.id);
			if (refund.state !== "REFUND_SUBMITTING") return;
			await execute(tx, `UPDATE billing_refunds SET state='REFUND_UNKNOWN',revision=revision+1 WHERE id=?`, [row.id]);
			if (transaction.is_primary) await execute(tx, `UPDATE billing_orders SET refund_state='REFUND_UNKNOWN',revision=revision+1 WHERE id=?`, [o.id]);
			count += 1;
		});
	}
	return count;
}

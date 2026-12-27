import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { execute, queryAll, queryOne } from "../../db/db";
import { order, orderDto, type Attempt, type Order } from "./orders.service";
import type { Fulfillment, PaymentTransaction } from "./payments.service";
import { enqueueVerify } from "./payments.service";
import { assertWrite, audit, confirm, fail, once } from "./security";
import { adjustCredits, compensateTask, getTaskTrace, listLedger } from "./ledger.service";
import { createAdminRefund, getAdminRefund, listAdminRefunds, previewRefund, rejectRefund, resolveRefund, submitRefund } from "./refund.service";
import { applyCaseAction, createReconciliationRun, getReconciliationCase, getReconciliationRun, listReconciliationCases, listReconciliationRuns, previewReconciliationImport, recordSettlement } from "./reconciliation.service";

export const billingAdminRouter = new Hono<AppEnv>();

billingAdminRouter.get("/orders", async (c) => {
	const q = c.req.query();
	const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
	const where: string[] = ["1=1"];
	const bind: unknown[] = [];
	for (const [key, column] of [["userId", "o.buyer_id"], ["orderNo", "o.order_no"], ["payState", "o.pay_state"], ["refundState", "o.refund_state"], ["latePaid", "o.late_paid::text"]] as const) {
		if (q[key]) { where.push(`${column}=?`); bind.push(key === "latePaid" ? q[key] : q[key]); }
	}
	if (q.outTradeNo) { where.push("EXISTS (SELECT 1 FROM payment_attempts a WHERE a.order_id=o.id AND a.out_trade_no=?)"); bind.push(q.outTradeNo); }
	if (q.tradeNo) { where.push("EXISTS (SELECT 1 FROM payment_transactions t WHERE t.order_id=o.id AND t.trade_no=?)"); bind.push(q.tradeNo); }
	if (q.cursor) { where.push("o.id < ?"); bind.push(q.cursor); }
	bind.push(limit);
	const rows = await queryAll<Order>(c.env.DB, `SELECT o.* FROM billing_orders o WHERE ${where.join(" AND ")} ORDER BY o.created_at DESC,o.id DESC LIMIT ?`, bind);
	return c.json({ items: rows.map(orderDto), nextCursor: rows.length === limit ? rows.at(-1)?.id : null });
});

billingAdminRouter.get("/orders/:id", async (c) => {
	const o = await order(c.env.DB, c.req.param("id"));
	const attempts = await queryAll<Attempt>(c.env.DB, `SELECT * FROM payment_attempts WHERE order_id=? ORDER BY created_at ASC,id ASC`, [o.id]);
	const transactions = await queryAll<PaymentTransaction>(c.env.DB, `SELECT * FROM payment_transactions WHERE order_id=? ORDER BY confirmed_at ASC,id ASC`, [o.id]);
	const fulfillments = await queryAll<Fulfillment>(c.env.DB, `SELECT * FROM order_fulfillments WHERE order_id=? ORDER BY benefit_key,period`, [o.id]);
	const origins = await queryAll<{ batch_id: string; fulfillment_id: string; operation_id: string; source_type: string; source_key: string; original_amount: number; remaining_amount: number; reserved_amount: number }>(c.env.DB, `SELECT o.batch_id,o.fulfillment_id,o.operation_id,b.source_type,b.source_key,b.original_amount,b.remaining_amount,b.reserved_amount FROM credit_origins o JOIN order_fulfillments f ON f.id=o.fulfillment_id JOIN team_credit_batches b ON b.id=o.batch_id WHERE f.order_id=? ORDER BY o.batch_id`, [o.id]);
	const events = await queryAll<{ event_key: string; attempt_id: string; source: string; outcome: string; created_at: string }>(c.env.DB, `SELECT e.event_key,e.attempt_id,e.source,e.outcome,e.created_at FROM payment_events e JOIN payment_attempts a ON a.id=e.attempt_id WHERE a.order_id=? ORDER BY e.created_at ASC,e.event_key ASC`, [o.id]);
	const refunds = await queryAll<{ id: string; refund_no: string; transaction_id: string; amount_fen: number; state: string; reason: string; revision: number; created_at: string; submitted_at: string | null; confirmed_at: string | null; evidence_ref: string | null; checked_at: string | null }>(c.env.DB, `SELECT r.id,r.refund_no,r.transaction_id,r.amount_fen,r.state,r.reason,r.revision,r.created_at,r.submitted_at,r.confirmed_at,r.evidence_ref,r.checked_at FROM billing_refunds r JOIN payment_transactions t ON t.id=r.transaction_id WHERE t.order_id=? ORDER BY r.created_at ASC`, [o.id]);
	const cases = await queryAll<{ id: string; kind: string; state: string; object_ref: string; delta_fen: number | null }>(c.env.DB, `SELECT id,kind,state,object_ref,delta_fen FROM reconciliation_cases WHERE order_id=? ORDER BY updated_at DESC LIMIT 50`, [o.id]);
	const timeline = [
		...events.map(e => ({ at: e.created_at, kind: "event", summary: `${e.source} ${e.outcome}` })),
		...attempts.map(a => ({ at: a.created_at, kind: "attempt", summary: `${a.mode} ${a.state} ${a.out_trade_no}` })),
		...transactions.map(t => ({ at: t.confirmed_at, kind: "transaction", summary: `${t.is_primary ? "主收款" : "额外收款"} ${t.trade_no}` })),
		...fulfillments.map(f => ({ at: f.state, kind: "fulfillment", summary: `${f.benefit_key} ${f.state} ${f.credits}` })),
		...refunds.map(r => ({ at: r.created_at, kind: "refund", summary: `${r.refund_no} ${r.state}` })),
	].sort((a, b) => String(a.at).localeCompare(String(b.at)));
	return c.json({
		order: orderDto(o),
		attempts: attempts.map(a => ({ id: a.id, outTradeNo: a.out_trade_no, mode: a.mode, cid: a.cid, state: a.state, expectedTradeNo: a.expected_trade_no, providerOId: a.provider_o_id, createdAt: a.created_at, sentAt: a.sent_at, lastCode: a.last_code })),
		transactions: transactions.map(t => ({ id: t.id, tradeNo: t.trade_no, amountFen: t.amount_fen, isPrimary: t.is_primary, paidAt: t.paid_at, timeSource: t.time_source, confirmedAt: t.confirmed_at })),
		fulfillments: fulfillments.map(f => ({ id: f.id, benefitKey: f.benefit_key, credits: f.credits, state: f.state, attempts: f.attempts, safeCode: f.safe_code, ledgerId: f.ledger_id, batchId: f.batch_id })),
		ledgerRefs: origins,
		refunds: refunds.map(r => ({ id: r.id, refundNo: r.refund_no, transactionId: r.transaction_id, amountFen: r.amount_fen, state: r.state, reason: r.reason, revision: r.revision, createdAt: r.created_at, submittedAt: r.submitted_at, confirmedAt: r.confirmed_at, evidenceRef: r.evidence_ref, checkedAt: r.checked_at })),
		cases,
		timeline,
	});
});

billingAdminRouter.post("/orders/:id/verify", async (c) => {
	assertWrite(c);
	const input = await c.req.json().catch(() => ({})) as { attemptId?: string };
	return c.json(await enqueueVerify(c, c.req.param("id"), { attemptId: input.attemptId, admin: true }), 202);
});

billingAdminRouter.post("/orders/:id/retry-fulfillment", async (c) => {
	const id = c.req.param("id");
	const input = await c.req.json().catch(() => ({})) as { previewId?: string; expectedRevision?: number; reason?: string };
	const result = await c.env.DB.$transaction(async (tx) => once(tx, c, "fulfillment.retry", { id, ...input }, async () => {
		const o = await order(tx, id, undefined, true);
		confirm(c, "fulfillment.retry", id, o.revision, { id }, input as never);
		if (o.fulfillment_state !== "ERROR") fail("FULFILLMENT_NOT_RETRYABLE", "仅失败待重试的履约可重试", 409);
		if (o.pay_state !== "PAID") fail("ORDER_NOT_PAID", "订单尚未支付", 409);
		if (!["NONE", "REFUND_FAILED"].includes(o.refund_state)) fail("ORDER_REFUNDING", "退款处理中不可重试发分", 409);
		await execute(tx, `UPDATE order_fulfillments SET state='PENDING',attempts=0,next_run_at=now(),safe_code=NULL WHERE order_id=? AND state IN ('ERROR','PENDING')`, [id]);
		await execute(tx, `UPDATE billing_orders SET fulfillment_state='PENDING',revision=revision+1 WHERE id=?`, [id]);
		await audit(tx, c, "fulfillment.retry", id, input.reason || "", { fulfillmentState: o.fulfillment_state }, { fulfillmentState: "PENDING" });
		return { state: "PENDING" };
	}));
	return c.json(result, 202);
});

billingAdminRouter.get("/ledger", async (c) => c.json(await listLedger(c)));
billingAdminRouter.get("/tasks/:id/trace", async (c) => c.json(await getTaskTrace(c, c.req.param("id"))));
billingAdminRouter.post("/adjustments", async (c) => {
	const input = await c.req.json().catch(() => ({}));
	return c.json(await adjustCredits(c, input), 201);
});
billingAdminRouter.post("/tasks/:id/compensations", async (c) => {
	const input = await c.req.json().catch(() => ({}));
	return c.json(await compensateTask(c, c.req.param("id"), input), 201);
});

billingAdminRouter.get("/refunds", async (c) => c.json(await listAdminRefunds(c)));
billingAdminRouter.get("/refunds/:id", async (c) => c.json(await getAdminRefund(c, c.req.param("id"))));
billingAdminRouter.post("/refunds", async (c) => c.json(await createAdminRefund(c, await c.req.json().catch(() => ({}))), 201));
billingAdminRouter.post("/refunds/:id/preview", async (c) => c.json(await previewRefund(c, c.req.param("id"))));
billingAdminRouter.post("/refunds/:id/submit", async (c) => c.json(await submitRefund(c, c.req.param("id"), await c.req.json().catch(() => ({}))), 202));
billingAdminRouter.post("/refunds/:id/reject", async (c) => c.json(await rejectRefund(c, c.req.param("id"), await c.req.json().catch(() => ({}))), 202));
billingAdminRouter.post("/refunds/:id/resolve", async (c) => c.json(await resolveRefund(c, c.req.param("id"), await c.req.json().catch(() => ({}))), 202));

billingAdminRouter.post("/reconciliation-imports/preview", async (c) => {
	const contentType = c.req.header("content-type") || "";
	if (!contentType.toLowerCase().includes("multipart/form-data")) fail("CSV_FILE_REQUIRED", "请使用 multipart 上传 CSV 文件", 422);
	const body = await c.req.parseBody();
	const file = body.file ?? body.csv;
	if (!(file instanceof Blob)) fail("CSV_FILE_REQUIRED", "请上传 CSV 文件", 422);
	const bytes = Buffer.from(await file.arrayBuffer());
	return c.json(await previewReconciliationImport(c, {
		bytes, merchantRef: String(body.merchantRef || ""), businessDate: String(body.businessDate || ""),
		timezone: typeof body.timezone === "string" ? body.timezone : undefined,
		encoding: typeof body.encoding === "string" ? body.encoding : undefined,
		mappingVersion: typeof body.mappingVersion === "string" ? body.mappingVersion : undefined,
		columnMap: typeof body.columnMap === "string" ? body.columnMap : undefined,
	}), 201);
});
billingAdminRouter.post("/reconciliation-runs", async (c) => c.json(await createReconciliationRun(c, await c.req.json().catch(() => ({}))), 202));
billingAdminRouter.get("/reconciliation-runs", async (c) => c.json(await listReconciliationRuns(c)));
billingAdminRouter.get("/reconciliation-runs/:id", async (c) => c.json(await getReconciliationRun(c, c.req.param("id"))));
billingAdminRouter.post("/reconciliation-runs/:id/settlements", async (c) => c.json(await recordSettlement(c, c.req.param("id"), await c.req.json().catch(() => ({}))), 201));
billingAdminRouter.get("/cases", async (c) => c.json(await listReconciliationCases(c)));
billingAdminRouter.get("/cases/:id", async (c) => c.json(await getReconciliationCase(c, c.req.param("id"))));
billingAdminRouter.post("/cases/:id/actions", async (c) => c.json(await applyCaseAction(c, c.req.param("id"), await c.req.json().catch(() => ({}))), 202));

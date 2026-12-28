import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { authMiddleware } from "../../middleware/auth";
import { queryAll, queryOne } from "../../db/db";
import { contentAdminRouter } from "./content-admin.routes";
import { catalogAdminRouter, pricingRouter } from "./catalog.routes";
import { settingsRouter } from "./settings.routes";
import { billingAdminRouter } from "./billing-admin.routes";
import { state } from "./settings.service";
import { order } from "./orders.service";
import { personalWallet } from "./catalog.service";
import { adjustmentSchema, compensationSchema } from "./ledger.service";
import { recoverability, refundRow, resolveRefundSchema } from "./refund.service";
import { caseActionSchema, getMetricsOverview, settlementSchema } from "./reconciliation.service";
import { assertAdmin, csrfToken, preview, fail, assertWrite } from "./security";
import { announcementsAdminRouter } from "./announcements.routes";
import { notificationsAdminRouter } from "./notifications.routes";
import { moderationAdminRouter, showcaseAdminRouter } from "./showcase.routes";
import { adminSubscriptionsRouter } from "./subscriptions.routes";
import { incidentAction, listIncidents, poolHealth, runPoolProbe, taskCosts } from "./pool-health.service";

export const commercialAdminRouter = new Hono<AppEnv>();
commercialAdminRouter.use("*", authMiddleware);
commercialAdminRouter.use("*", async (c, next) => {
	assertAdmin(c);
	c.header("Cache-Control", "no-store");
	return next();
});
commercialAdminRouter.get("/security/csrf", c => c.json({ token: csrfToken(c) }));
commercialAdminRouter.get("/audit-logs", async c => {
	const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 20));
	const items = await queryAll<{ id: string }>(c.env.DB, `SELECT * FROM admin_audit_logs WHERE (?='' OR action=?) AND (?='' OR object_id=?) AND (?='' OR id<?) ORDER BY occurred_at DESC,id DESC LIMIT ?`, [c.req.query("action") || "", c.req.query("action") || "", c.req.query("objectId") || "", c.req.query("objectId") || "", c.req.query("cursor") || "", c.req.query("cursor") || "", limit]);
	return c.json({ items, nextCursor: items.length === limit ? items.at(-1)?.id : null });
});

commercialAdminRouter.route("/settings", settingsRouter);
commercialAdminRouter.route("/billing", billingAdminRouter);
commercialAdminRouter.route("/billing", catalogAdminRouter);
commercialAdminRouter.route("/pricing", pricingRouter);
commercialAdminRouter.route("/content", contentAdminRouter);
commercialAdminRouter.route("/announcements", announcementsAdminRouter);
commercialAdminRouter.route("/", notificationsAdminRouter);
commercialAdminRouter.route("/showcase", showcaseAdminRouter);
commercialAdminRouter.route("/moderation", moderationAdminRouter);
commercialAdminRouter.route("/billing", adminSubscriptionsRouter);
commercialAdminRouter.get("/metrics/overview", async c => c.json(await getMetricsOverview(c)));
commercialAdminRouter.get("/metrics/task-costs", async c => c.json(await taskCosts(c, { from: c.req.query("from") || undefined, to: c.req.query("to") || undefined, modelKey: c.req.query("modelKey") || undefined, taskKind: c.req.query("taskKind") || undefined })));
commercialAdminRouter.get("/pool/health", async c => c.json(await poolHealth(c)));
commercialAdminRouter.post("/pool/probes", async c => {
	assertWrite(c);
	return c.json(await runPoolProbe(c, await c.req.json().catch(() => ({}))), 202);
});
commercialAdminRouter.get("/incidents", async c => c.json({ items: await listIncidents(c, c.req.query("state") || undefined), nextCursor: null }));
commercialAdminRouter.post("/incidents/:id/actions", async c => {
	const input = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	return c.json(await incidentAction(c, c.req.param("id"), input, input as never), 202);
});
commercialAdminRouter.post("/action-previews", async c => {
	assertWrite(c);
	const input = await c.req.json();
	if (input.action === "settings.publish") {
		const s = await state(c.env.DB, input.objectId);
		return c.json(preview(c, input.action, input.objectId, s.revision, input.input, { version: input.input.version }));
	}
	if (input.action === "payment.suspend" && ["payment-global-stop", "payment-zpay-stop"].includes(input.objectId)) {
		const s = await state(c.env.DB, input.objectId);
		return c.json(preview(c, input.action, input.objectId, s.revision, input.input, { before: s.suspended, after: input.input.suspended, oldCodesMayStillBePaid: true }));
	}
	if (input.action === "billing.adjust") {
		const payload = adjustmentSchema.parse({ beneficiaryId: input.input?.beneficiaryId, direction: input.input?.direction, credits: input.input?.credits, caseId: input.objectId ?? input.input?.caseId });
		const teamId = await personalWallet(c, payload.beneficiaryId);
		const team = await queryOne<{ credits: number; credits_frozen: number }>(c.env.DB, `SELECT credits,credits_frozen FROM teams WHERE id=?`, [teamId]);
		const before = team?.credits || 0;
		const after = payload.direction === "CREDIT" ? before + payload.credits : before - payload.credits;
		return c.json(preview(c, input.action, payload.caseId, 0, payload, { beneficiaryId: payload.beneficiaryId, teamId, direction: payload.direction, credits: payload.credits, creditsBefore: before, creditsAfter: after, sufficient: payload.direction === "CREDIT" || after >= 0 }));
	}
	if (input.action === "task.compensate") {
		const payload = compensationSchema.parse({ taskId: input.input?.taskId, deductLedgerId: input.input?.deductLedgerId, caseId: input.objectId ?? input.input?.caseId });
		const deduct = await queryOne<{ id: string; team_id: string; task_id: string | null; amount: number; entry_type: string }>(c.env.DB, `SELECT id,team_id,task_id,amount,entry_type FROM team_credit_ledger WHERE id=?`, [payload.deductLedgerId]);
		if (!deduct || deduct.entry_type !== "deduct") fail("DEDUCT_NOT_FOUND", "原扣减流水不存在", 404);
		const allocations = await queryAll<{ id: string; amount: number }>(c.env.DB, `SELECT id,amount FROM team_credit_allocations WHERE ledger_entry_id=?`, [deduct.id]);
		let compensableCredits = 0;
		for (const allocation of allocations) {
			const prior = await queryOne<{ n: number }>(c.env.DB, `SELECT COALESCE(SUM(b.original_amount),0)::int AS n FROM credit_origins co JOIN team_credit_batches b ON b.id=co.batch_id WHERE co.parent_allocation_id=?`, [allocation.id]);
			compensableCredits += Math.max(0, allocation.amount - Number(prior?.n || 0));
		}
		return c.json(preview(c, input.action, payload.caseId, 0, payload, { taskId: payload.taskId, deductLedgerId: payload.deductLedgerId, compensableCredits }));
	}
	if (input.action === "refund.create") {
		const transactionId = String(input.objectId || input.input?.transactionId || "");
		const rec = await recoverability(c.env.DB, transactionId);
		const payload = { transactionId };
		return c.json(preview(c, input.action, transactionId, 0, payload, { transactionId, amountFen: rec.transaction.amount_fen, recoverable: rec.recoverable, shortfallCredits: rec.shortfallCredits, holds: rec.holds }));
	}
	if (input.action === "refund.resolve") {
		const refund = await refundRow(c.env.DB, input.objectId);
		if (refund.state !== "REFUND_UNKNOWN") fail("REFUND_STATE_CONFLICT", "仅结果未知的退款可人工核实终态", 409);
		const payload = resolveRefundSchema.parse({ decision: input.input?.decision, evidenceRef: input.input?.evidenceRef, checkedAt: input.input?.checkedAt, ...(input.input?.verifiedAmountFen === undefined ? {} : { verifiedAmountFen: input.input.verifiedAmountFen }) });
		return c.json(preview(c, input.action, refund.id, refund.revision, payload, { refundId: refund.id, amountFen: refund.amount_fen, decision: payload.decision, evidenceRef: payload.evidenceRef, checkedAt: payload.checkedAt }));
	}
	if (input.action === "refund.reject") {
		const refund = await refundRow(c.env.DB, input.objectId);
		if (refund.state !== "REQUESTED") fail("REFUND_STATE_CONFLICT", "仅待确认申请可拒绝", 409);
		const payload = { refundId: refund.id };
		return c.json(preview(c, input.action, refund.id, refund.revision, payload, { refundId: refund.id, state: "REJECTED" }));
	}
	if (input.action === "reconciliation.settlement") {
		const payload = settlementSchema.parse({ batchRef: input.input?.batchRef, creditedAt: input.input?.creditedAt, netFen: input.input?.netFen, evidenceRef: input.input?.evidenceRef });
		const run = await queryOne<{ id: string; merchant_ref: string; totals: { netFen?: unknown } }>(c.env.DB, `SELECT id,merchant_ref,totals FROM reconciliation_runs WHERE id=?`, [input.objectId]);
		if (!run) fail("RUN_NOT_FOUND", "对账任务不存在", 404);
		const expectedNetFen = typeof run.totals?.netFen === "number" ? run.totals.netFen : null;
		const differenceFen = expectedNetFen === null ? null : payload.netFen - expectedNetFen;
		return c.json(preview(c, input.action, run.id, 0, payload, { runId: run.id, merchantRef: run.merchant_ref, batchRef: payload.batchRef, netFen: payload.netFen, expectedNetFen, differenceFen, status: differenceFen === null ? "UNVERIFIED" : differenceFen === 0 ? "MATCHED" : "DIFFERENCE" }));
	}
	if (input.action === "case.action") {
		const payload = caseActionSchema.parse({ action: input.input?.action, evidenceRef: typeof input.input?.evidenceRef === "string" ? input.input.evidenceRef.trim() : "" });
		const row = await queryOne<{ id: string; state: string; revision: number; order_id: string | null }>(c.env.DB, `SELECT id,state,revision,order_id FROM reconciliation_cases WHERE id=?`, [input.objectId]);
		if (!row) fail("CASE_NOT_FOUND", "差异案件不存在", 404);
		return c.json(preview(c, input.action, row.id, row.revision, payload, { caseId: row.id, currentState: row.state, action: payload.action, orderId: row.order_id }));
	}
	if (input.action === "content.takedown") {
		const objectType = String(input.input?.objectType || "project");
		if (objectType !== "project") fail("OBJECT_TYPE_UNSUPPORTED", "仅支持作品项目下架", 422);
		const project = await queryOne<{ id: string; name: string; owner_id: string | null; is_public: number }>(c.env.DB, `SELECT id,name,owner_id,is_public FROM projects WHERE id=?`, [input.objectId]);
		if (!project) fail("PROJECT_NOT_FOUND", "作品不存在", 404);
		const payload = { objectType: "project", objectId: project.id };
		return c.json(preview(c, input.action, project.id, 0, payload, { projectId: project.id, name: project.name, ownerId: project.owner_id, isPublicBefore: project.is_public === 1, after: "OFFLINE", notifyOwner: Boolean(project.owner_id) }));
	}
	if (input.action === "fulfillment.retry") {
		const o = await order(c.env.DB, input.objectId);
		return c.json(preview(c, input.action, input.objectId, o.revision, { id: input.objectId }, { fulfillmentState: o.fulfillment_state, after: "PENDING" }));
	}
	if (["product.publish", "product.offline", "price.publish"].includes(input.action)) {
		const price = input.action === "price.publish";
		const row = await queryAll<{ version?: number }>(c.env.DB, price ? `SELECT * FROM pricing_versions WHERE id=?` : `SELECT * FROM billing_products WHERE id=?`, [input.objectId]);
		if (!row[0]) fail("OBJECT_NOT_FOUND", "对象不存在", 404);
		return c.json(preview(c, input.action, input.objectId, row[0].version || 0, { id: input.objectId }, price ? { priceVersion: input.objectId } : { version: row[0].version }));
	}
	if (input.action === "announcement.publish") {
		const row = await queryOne<{ id: string; version: number; title: string; position_key: string }>(c.env.DB, `SELECT id,version,title,position_key FROM announcements WHERE id=? AND version=?`, [input.objectId, Number(input.input?.version || 0)]);
		if (!row) fail("ANNOUNCEMENT_NOT_FOUND", "公告版本不存在", 404);
		return c.json(preview(c, input.action, input.objectId, row.version, { version: Number(input.input?.version || 0), startAt: input.input?.startAt, endAt: input.input?.endAt, renotify: input.input?.renotify === true }, { title: row.title, positionKey: row.position_key, version: row.version }));
	}
	if (input.action === "announcement.offline") {
		const row = await queryOne<{ id: string; version: number; state: string }>(c.env.DB, `SELECT id,version,state FROM announcements WHERE id=? AND version=?`, [input.objectId, Number(input.input?.version || 0)]);
		if (!row) fail("ANNOUNCEMENT_NOT_FOUND", "公告版本不存在", 404);
		return c.json(preview(c, input.action, input.objectId, row.version, { version: Number(input.input?.version || 0) }, { stateBefore: row.state, stateAfter: "OFFLINE" }));
	}
	if (input.action === "notification.send") {
		const id = String(input.objectId);
		const campaign = await queryOne<{ id: string; status: string; template_snapshot: { type: string; title: string } }>(c.env.DB, `SELECT id,status,template_snapshot FROM notification_campaigns WHERE id=?`, [id]);
		if (!campaign) fail("CAMPAIGN_NOT_FOUND", "发送快照不存在", 404);
		const count = await queryOne<{ n: number }>(c.env.DB, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=?`, [id]);
		return c.json(preview(c, input.action, id, 0, { snapshotId: id, targetCount: count?.n || 0 }, { campaignId: id, targetCount: count?.n || 0, type: campaign.template_snapshot.type, title: campaign.template_snapshot.title }));
	}
	if (["notification.stop", "notification.recall", "notification.retry"].includes(input.action)) {
		const campaign = await queryOne<{ id: string; status: string; execution_version: number }>(c.env.DB, `SELECT id,status,execution_version FROM notification_campaigns WHERE id=?`, [input.objectId]);
		if (!campaign) fail("CAMPAIGN_NOT_FOUND", "发送批次不存在", 404);
		const count = await queryOne<{ n: number }>(c.env.DB, `SELECT count(*)::int AS n FROM notification_recipients WHERE campaign_id=? AND status=${input.action === "notification.retry" ? "'FAILED'" : "'PENDING'"}`, [campaign.id]);
		return c.json(preview(c, input.action, campaign.id, Number(campaign.execution_version), { executionVersion: Number(input.input?.executionVersion ?? campaign.execution_version) }, { status: campaign.status, affectedRecipients: count?.n || 0 }));
	}
	if (input.action === "showcase.publish") {
		const row = await queryOne<{ id: string; slot: string; version: number }>(c.env.DB, `SELECT id,slot,version FROM showcase_versions WHERE id=?`, [input.objectId]);
		if (!row) fail("SHOWCASE_NOT_FOUND", "门面版本不存在", 404);
		return c.json(preview(c, input.action, row.id, row.version, { id: row.id }, { slot: row.slot, version: row.version, after: "LIVE" }));
	}
	if (input.action === "moderation.decision") {
		const row = await queryOne<{ id: string; state: string; revision: number; object_type: string; object_id: string; public_reason: string | null }>(c.env.DB, `SELECT id,state,revision,object_type,object_id,public_reason FROM moderation_cases WHERE id=?`, [input.objectId]);
		if (!row) fail("MODERATION_CASE_NOT_FOUND", "审核案件不存在", 404);
		const payload = { decision: input.input?.decision, version: Number(input.input?.version ?? row.revision), publicReason: input.input?.publicReason || row.public_reason || "" };
		return c.json(preview(c, input.action, row.id, Number(row.revision), payload, { caseId: row.id, objectType: row.object_type, objectId: row.object_id, stateBefore: row.state, decision: payload.decision }));
	}
	if (input.action === "subscription.change") {
		const row = await queryOne<{ id: string; status: string; grant_paused: boolean; next_credit_grant_at: string | null }>(c.env.DB, `SELECT id,status,grant_paused,next_credit_grant_at FROM subscriptions WHERE id=?`, [input.objectId]);
		if (!row) fail("SUBSCRIPTION_NOT_FOUND", "订阅不存在", 404);
		const payload = { action: input.input?.action, caseId: String(input.input?.caseId || "") };
		return c.json(preview(c, input.action, row.id, 0, payload, { subscriptionId: row.id, status: row.status, grantPaused: row.grant_paused, nextCreditGrantAt: row.next_credit_grant_at, action: payload.action }));
	}
	if (input.action === "incident.action") {
		const row = await queryOne<{ id: string; state: string; revision: number; fingerprint: string }>(c.env.DB, `SELECT id,state,revision,fingerprint FROM pool_incidents WHERE id=?`, [input.objectId]);
		if (!row) fail("INCIDENT_NOT_FOUND", "告警不存在", 404);
		const payload = { action: input.input?.action, until: input.input?.until || null };
		return c.json(preview(c, input.action, row.id, Number(row.revision), payload, { incidentId: row.id, state: row.state, action: payload.action, fingerprint: row.fingerprint }));
	}
	fail("ACTION_UNKNOWN", "确认动作未登记");
});

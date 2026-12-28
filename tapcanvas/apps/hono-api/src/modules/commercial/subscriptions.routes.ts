import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { authMiddleware } from "../../middleware/auth";
import { execute, queryAll, queryOne } from "../../db/db";
import { audit, confirm, fail, once, type Confirmation } from "./security";
import { anchoredLocalDate, cycleMonths, nthPeriodStart } from "./membership-schedule";

type SubscriptionRow = {
	id: string; owner_id: string; plan_code: string; status: string; start_at: string; end_at: string;
	duration_days: number; daily_limit: number; billing_team_id: string | null; billing_cycle: string;
	monthly_credits: number; daily_gift_credits: number; concurrency_limit: number; capacity_label: string;
	credit_grant_count: number; credit_grants_issued: number; next_credit_grant_at: string | null;
	timezone: string; created_at: string; updated_at: string; canceled_at: string | null;
	billing_order_id: string | null; anchor_local: string | null; grant_paused: boolean;
};

function dto(row: SubscriptionRow) {
	return {
		id: row.id, ownerId: row.owner_id, planCode: row.plan_code, status: row.status, startAt: row.start_at, endAt: row.end_at,
		durationDays: row.duration_days, billingCycle: row.billing_cycle, monthlyCredits: row.monthly_credits,
		dailyGiftCredits: row.daily_gift_credits, concurrencyLimit: row.concurrency_limit, capacityLabel: row.capacity_label,
		creditGrantCount: row.credit_grant_count, creditGrantsIssued: row.credit_grants_issued,
		nextCreditGrantAt: row.next_credit_grant_at, timezone: row.timezone, createdAt: row.created_at, updatedAt: row.updated_at,
		canceledAt: row.canceled_at, billingOrderId: row.billing_order_id, anchorLocal: row.anchor_local, grantPaused: row.grant_paused,
	};
}

export const billingSubscriptionsRouter = new Hono<AppEnv>();
billingSubscriptionsRouter.use("*", authMiddleware);
billingSubscriptionsRouter.get("/", async c => {
	const rows = await queryAll<SubscriptionRow>(c.env.DB, `SELECT * FROM subscriptions WHERE owner_id=? ORDER BY created_at DESC,id DESC LIMIT 50`, [c.get("userId")!]);
	return c.json({ items: rows.map(dto), nextCursor: null });
});

export const adminSubscriptionsRouter = new Hono<AppEnv>();
adminSubscriptionsRouter.get("/subscriptions", async c => {
	const ownerId = c.req.query("ownerId") || "";
	const status = c.req.query("status") || "";
	const rows = await queryAll<SubscriptionRow>(c.env.DB, `SELECT * FROM subscriptions WHERE (?='' OR owner_id=?) AND (?='' OR status=?) ORDER BY created_at DESC,id DESC LIMIT 100`, [ownerId, ownerId, status, status]);
	return c.json({ items: rows.map(dto), nextCursor: null });
});
adminSubscriptionsRouter.get("/subscriptions/:id/grants", async c => {
	const sub = await queryOne<SubscriptionRow>(c.env.DB, `SELECT * FROM subscriptions WHERE id=?`, [c.req.param("id")]);
	if (!sub) fail("SUBSCRIPTION_NOT_FOUND", "订阅不存在", 404);
	const grants = await queryAll<{ id: string; grant_type: string; grant_key: string; amount: number; granted_at: string; expires_at: string | null; processed_at: string | null }>(c.env.DB, `SELECT id,grant_type,grant_key,amount,granted_at,expires_at,processed_at FROM membership_credit_grants WHERE subscription_id=? ORDER BY granted_at ASC,id ASC`, [sub.id]);
	return c.json({ subscription: dto(sub), items: grants.map(g => ({ id: g.id, grantType: g.grant_type, grantKey: g.grant_key, amount: g.amount, grantedAt: g.granted_at, expiresAt: g.expires_at, processedAt: g.processed_at })) });
});
adminSubscriptionsRouter.post("/subscriptions/:id/changes", async c => {
	const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	const id = c.req.param("id");
	return c.json(await c.env.DB.$transaction(async tx => once(tx, c, `subscription.change:${id}`, raw, async () => {
		const sub = await queryOne<SubscriptionRow>(tx, `SELECT * FROM subscriptions WHERE id=? FOR UPDATE`, [id]);
		if (!sub) fail("SUBSCRIPTION_NOT_FOUND", "订阅不存在", 404);
		const action = String(raw.action || "");
		if (!["REPAIR_SCHEDULE", "STOP_FUTURE"].includes(action)) fail("SUBSCRIPTION_ACTION_INVALID", "订阅纠错动作无效");
		if (!raw.caseId) fail("CASE_ID_REQUIRED", "请填写关联差错号");
		confirm(c, "subscription.change", id, 0, { action, caseId: String(raw.caseId) }, raw as unknown as Confirmation);
		if (action === "STOP_FUTURE") {
			const nowIso = new Date().toISOString();
			await execute(tx, `UPDATE subscriptions SET grant_paused=true,status='canceled',canceled_at=COALESCE(canceled_at,?),next_credit_grant_at=NULL,updated_at=? WHERE id=?`, [nowIso, nowIso, id]);
			await audit(tx, c, "subscription.stop_future", id, String(raw.reason || ""), { status: sub.status, grantPaused: sub.grant_paused }, { status: "canceled", grantPaused: true, caseId: raw.caseId });
			return { id, status: "canceled", grantPaused: true };
		}
		const tz = sub.timezone || "Asia/Shanghai";
		const anchor = sub.anchor_local || "";
		const months = cycleMonths(sub.billing_cycle);
		let nextAt: string | null = null;
		if (anchor && anchoredLocalDate(anchor, 0)) {
			const nextIndex = Math.max(0, sub.credit_grants_issued);
			nextAt = nextIndex < months ? nthPeriodStart(anchor, nextIndex, tz).toISOString() : null;
		}
		await execute(tx, `UPDATE subscriptions SET next_credit_grant_at=?,updated_at=? WHERE id=?`, [nextAt, new Date().toISOString(), id]);
		await audit(tx, c, "subscription.repair_schedule", id, String(raw.reason || ""), { nextCreditGrantAt: sub.next_credit_grant_at }, { nextCreditGrantAt: nextAt, caseId: raw.caseId });
		return { id, nextCreditGrantAt: nextAt };
	})));
});

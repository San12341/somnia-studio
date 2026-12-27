import type { Prisma, PrismaClient } from "@prisma/client";
import {
	expireTeamCreditBatches,
	grantTeamCreditsInTransaction,
} from "../team/team-credit-batch.service";
import {
	cycleMonths,
	formatLocalAnchor,
	localDateString,
	nextLocalMidnight,
	nthPeriodStart,
	parseAnchorLocal,
} from "../commercial/membership-schedule";

async function createCreditGrant(
	tx: Prisma.TransactionClient,
	input: {
		subscriptionId: string;
		ownerId: string;
		teamId: string;
		grantType: "monthly" | "daily";
		grantKey: string;
		amount: number;
		grantedAt: Date;
		expiresAt: Date | null;
	},
): Promise<boolean> {
	const exists = await tx.membership_credit_grants.findUnique({
		where: {
			subscription_id_grant_type_grant_key: {
				subscription_id: input.subscriptionId,
				grant_type: input.grantType,
				grant_key: input.grantKey,
			},
		},
		select: { id: true },
	});
	if (exists) return false;
	const grantId = crypto.randomUUID();
	const grantedAtIso = input.grantedAt.toISOString();
	await tx.membership_credit_grants.create({
		data: {
			id: grantId,
			subscription_id: input.subscriptionId,
			owner_id: input.ownerId,
			team_id: input.teamId,
			grant_type: input.grantType,
			grant_key: input.grantKey,
			amount: input.amount,
			granted_at: grantedAtIso,
			expires_at: input.expiresAt?.toISOString() ?? null,
			expired_amount: 0,
			processed_at: null,
		},
	});
	await grantTeamCreditsInTransaction(tx, {
		teamId: input.teamId,
		entryType: "topup",
		amount: input.amount,
		taskId: grantId,
		taskKind: `membership_${input.grantType}_grant`,
		actorUserId: input.ownerId,
		note: `membership:${input.subscriptionId}:${input.grantType}:${input.grantKey}`,
		nowIso: grantedAtIso,
		sourceType: `membership_${input.grantType}`,
		sourceKey: grantId,
		expiresAt: input.expiresAt?.toISOString() ?? null,
	});
	return true;
}

export async function grantInitialMembershipCredits(
	tx: Prisma.TransactionClient,
	input: { subscriptionId: string; ownerId: string; teamId: string; monthlyCredits: number; dailyGiftCredits: number; timezone: string },
	now: Date,
): Promise<void> {
	await createCreditGrant(tx, {
		subscriptionId: input.subscriptionId,
		ownerId: input.ownerId,
		teamId: input.teamId,
		grantType: "monthly",
		grantKey: "1",
		amount: input.monthlyCredits,
		grantedAt: now,
		expiresAt: null,
	});
	await createCreditGrant(tx, {
		subscriptionId: input.subscriptionId,
		ownerId: input.ownerId,
		teamId: input.teamId,
		grantType: "daily",
		grantKey: localDateString(now, input.timezone),
		amount: input.dailyGiftCredits,
		grantedAt: now,
		expiresAt: nextLocalMidnight(now, input.timezone),
	});
}

async function expireDailyGrant(db: PrismaClient, grantId: string, now: Date): Promise<boolean> {
	const grant = await db.membership_credit_grants.findUnique({ where: { id: grantId } });
	if (!grant || grant.grant_type !== "daily" || grant.processed_at || !grant.expires_at) return false;
	await expireTeamCreditBatches(db, { teamId: grant.team_id, nowIso: now.toISOString() });
	const processed = await db.membership_credit_grants.findUnique({ where: { id: grantId }, select: { processed_at: true } });
	if (!processed?.processed_at) throw new Error(`membership daily credit batch missing or not expired: ${grantId}`);
	return true;
}

function subscriptionAnchor(subscription: { anchor_local: string | null; start_at: string; timezone: string }): string {
	if (subscription.anchor_local && parseAnchorLocal(subscription.anchor_local)) return subscription.anchor_local;
	const start = new Date(subscription.start_at);
	return formatLocalAnchor(start, subscription.timezone || "Asia/Shanghai");
}

/** 按原始本地锚点计算第 n 期（1 起始）的发分时间；锚点缺失时回退到旧递增方式。 */
export function monthlyGrantTimeFor(subscription: { id: string; anchor_local: string | null; start_at: string; timezone: string; next_credit_grant_at?: string | null }, issued: number): Date {
	const anchor = subscriptionAnchor(subscription);
	if (subscription.anchor_local && parseAnchorLocal(subscription.anchor_local)) {
		return nthPeriodStart(anchor, Math.max(0, issued - 1), subscription.timezone || "Asia/Shanghai");
	}
	const base = new Date(subscription.next_credit_grant_at || subscription.start_at);
	base.setUTCMonth(base.getUTCMonth() + 1);
	return base;
}

export function subscriptionSchedule(subscription: { anchor_local: string | null; start_at: string; timezone: string; billing_cycle: string }): { anchorLocal: string; totalMonths: number } {
	return { anchorLocal: subscriptionAnchor(subscription), totalMonths: cycleMonths(subscription.billing_cycle) };
}

export async function processMembershipCreditGrants(
	db: PrismaClient,
	options: { now?: Date; limit?: number; ownerId?: string } = {},
): Promise<{ expired: number; subscriptionsExpired: number; monthlyGranted: number; dailyGranted: number; errors: number }> {
	const now = options.now ?? new Date();
	const nowIso = now.toISOString();
	const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 200)));
	const ownerId = options.ownerId?.trim() || undefined;
	let expired = 0;
	let monthlyGranted = 0;
	let dailyGranted = 0;
	let errors = 0;

	const dueExpiries = await db.membership_credit_grants.findMany({
		where: { grant_type: "daily", processed_at: null, expires_at: { lte: nowIso }, ...(ownerId ? { owner_id: ownerId } : {}) },
		orderBy: { expires_at: "asc" }, take: limit, select: { id: true },
	});
	for (const row of dueExpiries) {
		try { if (await expireDailyGrant(db, row.id, now)) expired += 1; }
		catch (error: unknown) { errors += 1; console.error("[membership-credit] daily expiry failed", { grantId: row.id, error }); }
	}

	const expiredSubscriptions = await db.subscriptions.updateMany({
		where: { status: "active", ...(ownerId ? { owner_id: ownerId } : {}), end_at: { lte: nowIso } },
		data: { status: "expired", next_credit_grant_at: null, updated_at: nowIso },
	});

	const dueMonthly = await db.subscriptions.findMany({
		where: {
			status: "active", grant_paused: false, ...(ownerId ? { owner_id: ownerId } : {}),
			monthly_credits: { gt: 0 }, next_credit_grant_at: { lte: nowIso }, end_at: { gt: nowIso },
		},
		orderBy: { next_credit_grant_at: "asc" }, take: limit,
	});
	for (const subscription of dueMonthly) {
		try {
			if (subscription.credit_grants_issued >= subscription.credit_grant_count) continue;
			if (!subscription.billing_team_id) throw new Error(`membership billing team missing: ${subscription.id}`);
			const issued = subscription.credit_grants_issued + 1;
			const anchor = subscriptionAnchor(subscription);
			const tz = subscription.timezone || "Asia/Shanghai";
			const grantAt = parseAnchorLocal(subscription.anchor_local || "") && subscription.anchor_local
				? nthPeriodStart(anchor, issued - 1, tz)
				: new Date(now);
			await db.$transaction(async (tx) => {
				const created = await createCreditGrant(tx, {
					subscriptionId: subscription.id, ownerId: subscription.owner_id, teamId: subscription.billing_team_id as string,
					grantType: "monthly", grantKey: String(issued), amount: subscription.monthly_credits, grantedAt: grantAt, expiresAt: null,
				});
				if (!created) return;
				const next = issued < subscription.credit_grant_count && subscription.anchor_local
					? nthPeriodStart(anchor, issued, tz).toISOString()
					: issued < subscription.credit_grant_count && subscription.next_credit_grant_at
						? (() => { const d = new Date(subscription.next_credit_grant_at); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString(); })()
						: null;
				await tx.subscriptions.update({ where: { id: subscription.id }, data: { credit_grants_issued: issued, next_credit_grant_at: next, updated_at: nowIso } });
				monthlyGranted += 1;
			});
		} catch (error: unknown) {
			errors += 1;
			console.error("[membership-credit] monthly grant failed", { subscriptionId: subscription.id, error });
		}
	}

	const activeMemberships = await db.subscriptions.findMany({
		where: { status: "active", ...(ownerId ? { owner_id: ownerId } : {}), daily_gift_credits: { gt: 0 }, start_at: { lte: nowIso }, end_at: { gt: nowIso } },
		orderBy: { start_at: "asc" }, take: limit,
	});
	for (const subscription of activeMemberships) {
		try {
			if (!subscription.billing_team_id) throw new Error(`membership billing team missing: ${subscription.id}`);
			const tz = subscription.timezone || "Asia/Shanghai";
			const grantKey = localDateString(now, tz);
			const created = await db.$transaction(tx => createCreditGrant(tx, {
				subscriptionId: subscription.id, ownerId: subscription.owner_id, teamId: subscription.billing_team_id as string,
				grantType: "daily", grantKey, amount: subscription.daily_gift_credits, grantedAt: now, expiresAt: nextLocalMidnight(now, tz),
			}));
			if (created) dailyGranted += 1;
		} catch (error: unknown) { errors += 1; console.error("[membership-credit] daily grant failed", { subscriptionId: subscription.id, error }); }
	}

	return { expired, subscriptionsExpired: expiredSubscriptions.count, monthlyGranted, dailyGranted, errors };
}

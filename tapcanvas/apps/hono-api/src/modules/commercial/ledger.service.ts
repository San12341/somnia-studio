import { z } from "zod";
import type { AppContext } from "../../types";
import { execute, queryAll, queryOne } from "../../db/db";
import { audit, confirm, fail, once, type Confirmation } from "./security";
import { personalWallet } from "./catalog.service";
import { grantTeamCreditsInTransaction, chargeTeamCreditBatchesInTransaction } from "../team/team-credit-batch.service";

const caseIdSchema = z.string().regex(/^[A-Za-z0-9:_-]{1,80}$/);
export const adjustmentSchema = z.object({
	beneficiaryId: z.string().min(1).max(80),
	direction: z.enum(["CREDIT", "DEBIT"]),
	credits: z.number().int().min(1).max(1_000_000_000),
	caseId: caseIdSchema,
}).strict();
export const compensationSchema = z.object({
	taskId: z.string().min(1).max(160),
	deductLedgerId: z.string().min(1).max(120),
	caseId: caseIdSchema,
}).strict();

type LedgerRow = {
	id: string; team_id: string; entry_type: string; amount: number; task_id: string | null; task_kind: string | null;
	actor_user_id: string | null; note: string | null; created_at: string; api_key_id: string | null;
	beneficiary_id: string | null; order_id: string | null;
};
type AllocationRow = { id: string; ledger_entry_id: string; batch_id: string; priority: number; amount: number; expired_amount: number };

export async function listLedger(c: AppContext) {
	const q = c.req.query();
	const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
	const where = ["1=1"];
	const bind: unknown[] = [];
	if (q.teamId) { where.push("l.team_id=?"); bind.push(q.teamId); }
	if (q.beneficiaryId) { where.push("COALESCE(w.buyer_id,l.actor_user_id)=?"); bind.push(q.beneficiaryId); }
	if (q.actorId) { where.push("l.actor_user_id=?"); bind.push(q.actorId); }
	if (q.entryType) { where.push("l.entry_type=?"); bind.push(q.entryType); }
	if (q.taskKind) { where.push("l.task_kind=?"); bind.push(q.taskKind); }
	if (q.taskId) { where.push("l.task_id=?"); bind.push(q.taskId); }
	if (q.orderId) { where.push("o.order_id=?"); bind.push(q.orderId); }
	if (q.modelKey) { where.push("COALESCE(l.note,'') LIKE ?"); bind.push(`%model:${q.modelKey}%`); }
	if (q.from) { where.push("l.created_at::timestamptz >= ?::timestamptz"); bind.push(q.from); }
	if (q.to) { where.push("l.created_at::timestamptz < ?::timestamptz"); bind.push(q.to); }
	if (q.cursor) {
		where.push("(l.created_at::timestamptz, l.id) < (COALESCE((SELECT created_at::timestamptz FROM team_credit_ledger WHERE id=?), '-infinity'::timestamptz), ?)");
		bind.push(q.cursor, q.cursor);
	}
	bind.push(limit);
	const rows = await queryAll<LedgerRow>(c.env.DB, `
		SELECT l.id,l.team_id,l.entry_type,l.amount,l.task_id,l.task_kind,l.actor_user_id,l.note,l.created_at,l.api_key_id,
		       w.buyer_id AS beneficiary_id, o.order_id AS order_id
		FROM team_credit_ledger l
		LEFT JOIN billing_wallets w ON w.team_id=l.team_id
		LEFT JOIN (
			SELECT ca.ledger_entry_id, min(f.order_id) AS order_id
			FROM team_credit_allocations ca
			JOIN credit_origins co ON co.batch_id=ca.batch_id
			JOIN order_fulfillments f ON f.id=co.fulfillment_id
			GROUP BY ca.ledger_entry_id
		) o ON o.ledger_entry_id=l.id
		WHERE ${where.join(" AND ")}
		ORDER BY l.created_at DESC,l.id DESC LIMIT ?`, bind);
	const ids = rows.map(r => r.id);
	const allocations = ids.length
		? await queryAll<AllocationRow>(c.env.DB, `SELECT id,ledger_entry_id,batch_id,priority,amount,expired_amount FROM team_credit_allocations WHERE ledger_entry_id IN (${ids.map(() => "?").join(",")}) ORDER BY ledger_entry_id,priority`, ids)
		: [];
	const byLedger = new Map<string, AllocationRow[]>();
	for (const a of allocations) { const list = byLedger.get(a.ledger_entry_id) || []; list.push(a); byLedger.set(a.ledger_entry_id, list); }
	return {
		items: rows.map(r => ({
			id: r.id, teamId: r.team_id, beneficiaryId: r.beneficiary_id, actorId: r.actor_user_id, entryType: r.entry_type,
			amount: r.amount, taskId: r.task_id, taskKind: r.task_kind, note: r.note, createdAt: r.created_at, apiKeyId: r.api_key_id,
			orderId: r.order_id,
			allocations: (byLedger.get(r.id) || []).map(a => ({ batchId: a.batch_id, priority: a.priority, amount: a.amount, expiredAmount: a.expired_amount })),
		})),
		nextCursor: rows.length === limit ? rows.at(-1)?.id : null,
	};
}

export async function getTaskTrace(c: AppContext, taskId: string) {
	const ledger = await queryAll<LedgerRow>(c.env.DB, `SELECT l.*, w.buyer_id AS beneficiary_id, NULL::text AS order_id FROM team_credit_ledger l LEFT JOIN billing_wallets w ON w.team_id=l.team_id WHERE l.task_id=? OR l.task_id LIKE ? ORDER BY l.created_at ASC,l.id ASC`, [taskId, `comp:%:${taskId}`]);
	const quotes = await queryAll<Record<string, unknown>>(c.env.DB, `SELECT id,team_id,buyer_id,price_id,inputs_digest,snapshot,max_credits,expires_at,logical_task_id,state FROM task_quotes WHERE logical_task_id=? OR id=?`, [taskId, taskId]);
	const attempts = await queryAll<Record<string, unknown>>(c.env.DB, `SELECT logical_task_id,attempt_no,trace_id,pool_task_id,account_ref,status,cost_micros,error_code,created_at FROM task_attempts WHERE logical_task_id=? ORDER BY attempt_no`, [taskId]);
	if (!ledger.length && !quotes.length && !attempts.length) fail("TASK_NOT_FOUND", "任务证据不存在", 404);
	const ledgerIds = ledger.map(l => l.id);
	const allocations = ledgerIds.length
		? await queryAll<AllocationRow>(c.env.DB, `SELECT id,ledger_entry_id,batch_id,priority,amount,expired_amount FROM team_credit_allocations WHERE ledger_entry_id IN (${ledgerIds.map(() => "?").join(",")}) ORDER BY ledger_entry_id,priority`, ledgerIds)
		: [];
	const allocationIds = allocations.map(a => a.id);
	const compensations = allocationIds.length
		? await queryAll<Record<string, unknown>>(c.env.DB, `
			SELECT co.operation_id,co.parent_allocation_id,co.batch_id,b.source_type,b.source_key,b.original_amount,b.expires_at,b.granted_at,l.id AS ledger_id,l.entry_type
			FROM credit_origins co
			JOIN team_credit_batches b ON b.id=co.batch_id
			JOIN team_credit_ledger l ON l.task_id=co.operation_id
			WHERE co.parent_allocation_id IN (${allocations.map(() => "?").join(",")})
			ORDER BY b.granted_at`, allocationIds)
		: [];
	const deducted = ledger.filter(l => l.entry_type === "deduct").reduce((sum, l) => sum + l.amount, 0);
	const reserved = ledger.filter(l => l.entry_type === "reserve").reduce((sum, l) => sum + l.amount, 0);
	const released = ledger.filter(l => l.entry_type === "release").reduce((sum, l) => sum + l.amount, 0);
	const quote = quotes[0] as { max_credits?: number } | undefined;
	return {
		taskId,
		quote: quotes[0] || null,
		attempts,
		holds: ledger.filter(l => l.entry_type === "reserve").map(l => ({ id: l.id, taskId: l.task_id, taskKind: l.task_kind, amount: l.amount, createdAt: l.created_at })),
		ledger: ledger.map(l => ({ id: l.id, teamId: l.team_id, beneficiaryId: l.beneficiary_id, actorId: l.actor_user_id, entryType: l.entry_type, amount: l.amount, taskKind: l.task_kind, note: l.note, createdAt: l.created_at, allocations: allocations.filter(a => a.ledger_entry_id === l.id) })),
		settlement: { reserved, deducted, released, pending: Math.max(0, reserved - deducted - released) },
		compensations,
		costCoverage: { quoted: Boolean(quote), maxCredits: quote?.max_credits ?? null, deducted, uncovered: quote ? Math.max(0, deducted - Number(quote.max_credits || 0)) : deducted },
	};
}

export async function adjustCredits(c: AppContext, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const payload = adjustmentSchema.parse({ beneficiaryId: body.beneficiaryId, direction: body.direction, credits: body.credits, caseId: body.caseId });
	const teamId = await personalWallet(c, payload.beneficiaryId);
	const nowIso = new Date().toISOString();
	return await c.env.DB.$transaction(async tx => once(tx, c, "billing.adjust", body, async () => {
		confirm(c, "billing.adjust", payload.caseId, 0, payload, body as unknown as Confirmation);
		const existing = await queryOne<{ id: string }>(tx, `SELECT id FROM team_credit_ledger WHERE task_id=? AND task_kind='admin_adjustment'`, [`adjust:${payload.caseId}`]);
		if (existing) fail("ADJUSTMENT_EXISTS", "纠错案件已存在调账记录", 409);
		const before = await queryOne<{ credits: number; credits_frozen: number }>(tx, `SELECT credits,credits_frozen FROM teams WHERE id=? FOR UPDATE`, [teamId]);
		const taskId = `adjust:${payload.caseId}`;
		let ledgerId: string | null = null;
		let granted = false;
		if (payload.direction === "CREDIT") {
			const result = await grantTeamCreditsInTransaction(tx, {
				teamId, entryType: "topup", amount: payload.credits, taskId, taskKind: "admin_adjustment",
				sourceType: "admin_adjustment", sourceKey: taskId, actorUserId: c.get("userId"), note: `case:${payload.caseId}`, nowIso,
			});
			ledgerId = result.ledgerEntryId; granted = result.granted;
		} else {
			const result = await chargeTeamCreditBatchesInTransaction(tx, {
				teamId, entryType: "deduct", amount: payload.credits, taskId, taskKind: "admin_adjustment",
				actorUserId: c.get("userId"), note: `case:${payload.caseId}`, nowIso,
			});
			ledgerId = result.ledgerEntryId; granted = result.charged;
			if (!result.charged) fail("INSUFFICIENT_CREDITS", "受益人钱包余额不足", 422);
		}
		const after = await queryOne<{ credits: number; credits_frozen: number }>(tx, `SELECT credits,credits_frozen FROM teams WHERE id=?`, [teamId]);
		await execute(tx, `INSERT INTO credit_events(operation_id,team_id,ledger_id,beneficiary_id,delta_credits,cause) VALUES(?,?,?,?,?,?) ON CONFLICT(operation_id) DO NOTHING`, [taskId, teamId, ledgerId, payload.beneficiaryId, payload.direction === "CREDIT" ? payload.credits : -payload.credits, "admin_adjustment"]);
		await audit(tx, c, "billing.adjust", payload.caseId, String(body.reason || ""), { credits: before?.credits ?? null, creditsFrozen: before?.credits_frozen ?? null }, { credits: after?.credits ?? null, creditsFrozen: after?.credits_frozen ?? null, direction: payload.direction, adjustedCredits: payload.credits, applied: granted });
		return { caseId: payload.caseId, ledgerId, balance: after?.credits ?? 0, creditsFrozen: after?.credits_frozen ?? 0 };
	}));
}

export async function compensateTask(c: AppContext, taskId: string, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const payload = compensationSchema.parse({ taskId, deductLedgerId: body.deductLedgerId, caseId: body.caseId });
	const nowIso = new Date().toISOString();
	return await c.env.DB.$transaction(async tx => once(tx, c, "task.compensate", body, async () => {
		confirm(c, "task.compensate", payload.caseId, 0, payload, body as unknown as Confirmation);
		await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, `comp:${payload.caseId}`);
		const deduct = await queryOne<{ id: string; team_id: string; task_id: string | null; amount: number; entry_type: string }>(tx, `SELECT id,team_id,task_id,amount,entry_type FROM team_credit_ledger WHERE id=? FOR UPDATE`, [payload.deductLedgerId]);
		if (!deduct || deduct.entry_type !== "deduct") fail("DEDUCT_NOT_FOUND", "原扣减流水不存在", 404);
		if (deduct.task_id !== taskId) fail("TASK_LEDGER_MISMATCH", "扣减流水不属于该任务", 409);
		const allocations = await queryAll<{ id: string; batch_id: string; amount: number }>(tx, `SELECT id,batch_id,amount FROM team_credit_allocations WHERE ledger_entry_id=? ORDER BY priority,id`, [deduct.id]);
		if (!allocations.length) fail("NO_DEDUCT_ALLOCATIONS", "扣减流水缺少分摊记录", 409);
		const grants: Array<{ allocationId: string; batchId: string; ledgerId: string; credits: number; expiresAt: string | null }> = [];
		let totalCredits = 0;
		for (const allocation of allocations) {
			const prior = await queryOne<{ n: number }>(tx, `SELECT COALESCE(SUM(b.original_amount),0)::int AS n FROM credit_origins co JOIN team_credit_batches b ON b.id=co.batch_id WHERE co.parent_allocation_id=?`, [allocation.id]);
			const remaining = allocation.amount - Number(prior?.n || 0);
			if (remaining <= 0) continue;
			const source = await queryOne<{ expires_at: string | null }>(tx, `SELECT expires_at FROM team_credit_batches WHERE id=?`, [allocation.batch_id]);
			const compTaskId = `comp:${payload.caseId}:${allocation.id}`;
			const result = await grantTeamCreditsInTransaction(tx, {
				teamId: deduct.team_id, entryType: "topup", amount: remaining, taskId: compTaskId,
				taskKind: "task_compensation", sourceType: "task_compensation", sourceKey: compTaskId,
				actorUserId: c.get("userId"), note: `case:${payload.caseId} task:${taskId}`, nowIso,
				expiresAt: source?.expires_at ?? null,
			});
			const batch = await queryOne<{ id: string }>(tx, `SELECT id FROM team_credit_batches WHERE team_id=? AND source_type='task_compensation' AND source_key=?`, [deduct.team_id, compTaskId]);
			if (!batch) fail("COMPENSATION_BATCH_MISSING", "补偿批次写入失败", 503);
			await execute(tx, `INSERT INTO credit_origins(batch_id,parent_allocation_id,operation_id) VALUES(?,?,?) ON CONFLICT(batch_id) DO NOTHING`, [batch.id, allocation.id, compTaskId]);
			await execute(tx, `INSERT INTO credit_events(operation_id,team_id,ledger_id,beneficiary_id,delta_credits,cause) SELECT ?,?,?,buyer_id,?, 'task_compensation' FROM billing_wallets WHERE team_id=? ON CONFLICT(operation_id) DO NOTHING`, [`evt:${compTaskId}`, deduct.team_id, result.ledgerEntryId, remaining, deduct.team_id]);
			grants.push({ allocationId: allocation.id, batchId: batch.id, ledgerId: result.ledgerEntryId, credits: remaining, expiresAt: source?.expires_at ?? null });
			totalCredits += remaining;
		}
		if (!grants.length) fail("COMPENSATION_NOTHING", "没有可补的已扣积分", 409);
		const balance = await queryOne<{ credits: number }>(tx, `SELECT credits FROM teams WHERE id=?`, [deduct.team_id]);
		await audit(tx, c, "task.compensate", payload.caseId, String(body.reason || ""), { deductLedgerId: deduct.id, taskId }, { credits: totalCredits, grants: grants.map(g => ({ allocationId: g.allocationId, credits: g.credits })) });
		return { caseId: payload.caseId, taskId, totalCredits, grants, balance: balance?.credits ?? 0 };
	}));
}

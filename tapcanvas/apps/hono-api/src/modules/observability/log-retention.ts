import { getPrismaClient } from "../../platform/node/prisma";

/**
 * EXP-92 日志保留 sweep（design §5.5 / OP-4 / D3）。
 * 镜像 flow-version-retention 调度机制：每日 interval + 启动延迟 60s +
 * 批 250 条 + 批间 pause 100ms + unref + 优雅停机注销 + NODE_ENV=test 跳过。
 *
 * api_request_logs 按 started_at（有索引）30 天、vendor_api_call_logs 按
 * finished_at（有索引，Q-3）90 天；env 同名天数覆盖（整数 ≥1，0 钳制到 1）。
 * 保留 sweep 为后台调度任务，不暴露端点（api-contract §9.4）。
 */

const DEFAULT_REQUEST_LOG_RETENTION_DAYS = 30;
const DEFAULT_VENDOR_LOG_RETENTION_DAYS = 90;
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETENTION_INITIAL_DELAY_MS = 60 * 1000;
const RETENTION_BATCH_SIZE = 250;
const RETENTION_BATCH_PAUSE_MS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export type LogRetentionTableResult = Readonly<{
	cutoffIso: string;
	deleted: number;
	batches: number;
}>;

export type LogRetentionSweepResult = Readonly<{
	requestLogs: LogRetentionTableResult;
	vendorCallLogs: LogRetentionTableResult;
	durationMs: number;
}>;

export type LogRetentionSweepOptions = Readonly<{
	now?: Date;
	batchSize?: number;
	pauseBetweenBatchesMs?: number;
	/** 测试注入：跳过 env 读取直接指定保留天数 */
	requestRetentionDays?: number;
	vendorRetentionDays?: number;
}>;

/** env 天数解析：数字取整并钳制 ≥1（REQUEST_LOG_RETENTION_DAYS=0 → 1）；非法值回退默认 */
export function readLogRetentionDays(raw: unknown, fallbackDays: number): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return fallbackDays;
	return Math.max(1, Math.trunc(n));
}

function positiveInteger(value: number, name: string): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive integer`);
	}
	return value;
}

async function pause(durationMs: number): Promise<void> {
	if (durationMs <= 0) return;
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, durationMs);
		timer.unref?.();
	});
}

function retentionCutoffIso(now: Date, days: number): string {
	return new Date(now.getTime() - days * DAY_MS).toISOString();
}

async function sweepExpiredRequestLogs(
	options: LogRetentionSweepOptions,
): Promise<LogRetentionTableResult> {
	const days =
		options.requestRetentionDays ??
		readLogRetentionDays(process.env.REQUEST_LOG_RETENTION_DAYS, DEFAULT_REQUEST_LOG_RETENTION_DAYS);
	const cutoffIso = retentionCutoffIso(options.now ?? new Date(), days);
	const batchSize = positiveInteger(
		options.batchSize ?? RETENTION_BATCH_SIZE,
		"log retention batch size",
	);
	const pauseBetweenBatchesMs = Math.max(
		0,
		Math.trunc(options.pauseBetweenBatchesMs ?? RETENTION_BATCH_PAUSE_MS),
	);
	const prisma = getPrismaClient();

	let deleted = 0;
	let batches = 0;
	for (;;) {
		// 选批（started_at 升序，走 idx_api_request_logs_started_at）
		const rows = await prisma.api_request_logs.findMany({
			select: { id: true },
			where: { started_at: { lt: cutoffIso } },
			orderBy: { started_at: "asc" },
			take: batchSize,
		});
		if (!rows.length) break;
		const ids = rows.map((row) => row.id);
		// 选删间复检 started_at < cutoff，防竞态（同 flow 版）
		const result = await prisma.api_request_logs.deleteMany({
			where: { id: { in: ids }, started_at: { lt: cutoffIso } },
		});
		deleted += result.count;
		batches += 1;
		await pause(pauseBetweenBatchesMs);
	}

	return { cutoffIso, deleted, batches };
}

async function sweepExpiredVendorCallLogs(
	options: LogRetentionSweepOptions,
): Promise<LogRetentionTableResult> {
	const days =
		options.vendorRetentionDays ??
		readLogRetentionDays(process.env.VENDOR_LOG_RETENTION_DAYS, DEFAULT_VENDOR_LOG_RETENTION_DAYS);
	const cutoffIso = retentionCutoffIso(options.now ?? new Date(), days);
	const batchSize = positiveInteger(
		options.batchSize ?? RETENTION_BATCH_SIZE,
		"log retention batch size",
	);
	const pauseBetweenBatchesMs = Math.max(
		0,
		Math.trunc(options.pauseBetweenBatchesMs ?? RETENTION_BATCH_PAUSE_MS),
	);
	const prisma = getPrismaClient();

	let deleted = 0;
	let batches = 0;
	for (;;) {
		// 按 finished_at 判过期（Q-3：该列有索引；created_at 无索引）
		const rows = await prisma.vendor_api_call_logs.findMany({
			select: { user_id: true, vendor: true, task_id: true },
			where: { finished_at: { lt: cutoffIso } },
			orderBy: { finished_at: "asc" },
			take: batchSize,
		});
		if (!rows.length) break;
		// 复合主键以三标量字段 AND 表达（WhereInput 无 user_id_vendor_task_id 过滤器）；
		// finished_at < cutoff 选删间复检，防竞态（同 flow 版）
		const result = await prisma.vendor_api_call_logs.deleteMany({
			where: {
				OR: rows.map((row) => ({
					user_id: row.user_id,
					vendor: row.vendor,
					task_id: row.task_id,
					finished_at: { lt: cutoffIso },
				})),
			},
		});
		deleted += result.count;
		batches += 1;
		await pause(pauseBetweenBatchesMs);
	}

	return { cutoffIso, deleted, batches };
}

let activeSweep: Promise<LogRetentionSweepResult> | null = null;

/** 单次 sweep 串行执行两表；activeSweep 去重并发（同 flow 版） */
export async function sweepExpiredLogs(
	options: LogRetentionSweepOptions = {},
): Promise<LogRetentionSweepResult> {
	if (activeSweep) return await activeSweep;
	const sweep = (async () => {
		const startedAt = Date.now();
		const requestLogs = await sweepExpiredRequestLogs(options);
		const vendorCallLogs = await sweepExpiredVendorCallLogs(options);
		return {
			requestLogs: { cutoffIso: requestLogs.cutoffIso, deleted: requestLogs.deleted, batches: requestLogs.batches },
			vendorCallLogs: { cutoffIso: vendorCallLogs.cutoffIso, deleted: vendorCallLogs.deleted, batches: vendorCallLogs.batches },
			durationMs: Date.now() - startedAt,
		};
	})();
	activeSweep = sweep;
	try {
		return await sweep;
	} finally {
		if (activeSweep === sweep) activeSweep = null;
	}
}

export function startLogRetentionScheduler(): () => void {
	if (process.env.NODE_ENV === "test") return () => undefined;
	let stopped = false;
	const runSweep = (): void => {
		if (stopped) return;
		void sweepExpiredLogs()
			.then((result) => {
				console.info("[log-retention] sweep completed", result);
			})
			.catch((error: unknown) => {
				console.error("[log-retention] sweep failed", error);
			});
	};
	const initialTimer = setTimeout(runSweep, RETENTION_INITIAL_DELAY_MS);
	const intervalTimer = setInterval(runSweep, RETENTION_INTERVAL_MS);
	initialTimer.unref?.();
	intervalTimer.unref?.();
	return () => {
		stopped = true;
		clearTimeout(initialTimer);
		clearInterval(intervalTimer);
	};
}

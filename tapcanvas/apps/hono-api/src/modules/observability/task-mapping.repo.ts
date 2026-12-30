import { Prisma } from "@prisma/client";
import { normalizeVendorCallLogKey } from "../task/vendor-call-logs.repo";
import { getPrismaClient } from "../../platform/node/prisma";

/**
 * EXP-94 改进点 2：taskId ↔ requestId 映射反查（api-contract §3.2 / §3.3）。
 *
 * - OBS-05（按 requestId 精查任务）：vendor_api_call_logs.request_id 索引等值查询
 *   （idx_vendor_api_call_logs_request_id）；恒 200 语义由路由层承担，repo 未命中
 *   即空数组（EC-94-02）；started_at 降序、null 视为最早（NULLS LAST）、防御上限 20（EC-94-03）。
 * - OBS-06（按 taskId 解析 requestId）：vendor 直查 vendor_api_call_logs；muse 经
 *   vendor_task_refs.pid 反查 task_id 后同链路（EC-94-04 三态语义由路由层区分）。
 *   多行命中按 started_at 降序取最新一行（null 视为最早），request_id NULL 即诚实
 *   返回 null，不做跨行兜底猜测（EC-94-05）。
 *
 * 严格只读（BR-94-1）。
 */

/** EC-94-03：OBS-05 防御性上限（正常一个 requestId 触发任务数远小于此） */
export const TASKS_BY_REQUEST_MAX = 20;

export type TaskMappingRow = {
	/** 本地任务 ID（= vendor_api_call_logs.task_id） */
	taskId: string;
	/** 厂商标识（canonical，muse:* 归一为 muse，与 Tab2 列表口径一致） */
	vendor: string;
	/** 任务类型，可 null */
	taskKind: string | null;
	/** vendor 域枚举：running | succeeded | failed */
	status: string;
	/** 行开始时间（ISO UTC）；未开始执行可为 null */
	startedAt: string | null;
};

type VendorCallLogRawRow = {
	task_id: string;
	vendor: string;
	task_kind: string | null;
	status: string;
	started_at: string | null;
};

function normalizeTaskId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}

function mapTaskMappingRow(row: VendorCallLogRawRow): TaskMappingRow {
	return {
		taskId: row.task_id,
		vendor: normalizeVendorCallLogKey(row.vendor),
		taskKind: row.task_kind ?? null,
		status: row.status,
		startedAt: row.started_at ?? null,
	};
}

/**
 * OBS-05 数据源：按 requestId 等值查询关联任务，started_at 降序（null 视为最早），
 * 防御上限 20 条（EC-94-02/03）。
 */
export async function listTasksByRequestId(
	requestId: string,
	options?: { limit?: number },
): Promise<TaskMappingRow[]> {
	const normalized = normalizeTaskId(requestId);
	if (!normalized) return [];
	const limit = Math.max(1, Math.min(TASKS_BY_REQUEST_MAX, Math.floor(options?.limit ?? TASKS_BY_REQUEST_MAX)));
	const rows = await getPrismaClient().$queryRaw<VendorCallLogRawRow[]>(Prisma.sql`
		SELECT task_id, vendor, task_kind, status, started_at
		FROM vendor_api_call_logs
		WHERE request_id = ${normalized}
		ORDER BY started_at DESC NULLS LAST
		LIMIT ${limit}
	`);
	return (Array.isArray(rows) ? rows : []).map(mapTaskMappingRow);
}

/**
 * OBS-06（source=vendor）数据源：task_id 等值查询，多行命中取 started_at 最新行
 * （null 视为最早）；该行 request_id 为 NULL 即返回 null（EC-94-05 诚实降级）。
 * 返回 null = 无映射（历史行或无行，路由层不区分——vendor 域不做 not_mapped 判定）。
 */
export async function resolveRequestIdByVendorTaskId(
	taskId: string,
): Promise<string | null> {
	const normalized = normalizeTaskId(taskId);
	if (!normalized) return null;
	const rows = await getPrismaClient().$queryRaw<Array<{ request_id: string | null }>>(Prisma.sql`
		SELECT request_id
		FROM vendor_api_call_logs
		WHERE task_id = ${normalized}
		ORDER BY started_at DESC NULLS LAST
		LIMIT 1
	`);
	const row = Array.isArray(rows) ? rows[0] : undefined;
	if (!row) return null;
	return normalizeTaskId(row.request_id);
}

/**
 * OBS-06（source=muse）数据源：muse tid 经 vendor_task_refs.pid 反查 task_id，
 * 再按 vendor 链路取 request_id。
 * - pid 无记录 → { mapped: false }（路由层返回 not_mapped，EC-94-04 形态三）；
 * - pid 有记录但 task_id 无 vendor 行或该行 request_id 为 NULL → { mapped: true, requestId: null }
 *   （历史无映射态，无 reason）。
 */
export async function resolveRequestIdByMuseTaskId(
	museTaskId: string,
): Promise<{ mapped: boolean; requestId: string | null }> {
	const normalized = normalizeTaskId(museTaskId);
	if (!normalized) return { mapped: false, requestId: null };
	const refs = await getPrismaClient().$queryRaw<Array<{ task_id: string | null }>>(Prisma.sql`
		SELECT task_id
		FROM vendor_task_refs
		WHERE pid = ${normalized}
		ORDER BY updated_at DESC
		LIMIT 1
	`);
	const ref = Array.isArray(refs) ? refs[0] : undefined;
	const localTaskId = normalizeTaskId(ref?.task_id);
	if (!localTaskId) return { mapped: false, requestId: null };
	return { mapped: true, requestId: await resolveRequestIdByVendorTaskId(localTaskId) };
}

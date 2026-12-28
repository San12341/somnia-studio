import type { PrismaClient } from "../../types";
import { getPrismaClient } from "../../platform/node/prisma";

export type ApiRequestLogRow = {
	id: string;
	user_id: string | null;
	api_key_id: string | null;
	method: string;
	path: string;
	status: number | null;
	stage: string | null;
	aborted: number;
	started_at: string;
	finished_at: string | null;
	duration_ms: number | null;
	trace_json: string | null;
	created_at: string;
	updated_at: string;
};

export async function ensureApiRequestLogsSchema(db: PrismaClient): Promise<void> {
	void db;
}

function normalizeString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}

function normalizeStatus(value: unknown): number | null {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n)) return null;
	const status = Math.trunc(n);
	if (status < 0 || status > 999) return null;
	return status;
}

const MAX_TRACE_CHARS = 18_000;

// EXP-84 P0-2（R-1）：按主键读的入参防御——trim + 长度上限 128，
// 与 ensureRequestId（trace.ts）生成/复用口径一致；库内所有 ID 均 ≤128。
const MAX_REQUEST_ID_LENGTH = 128;

export async function getApiRequestLogById(
	db: PrismaClient,
	requestId: unknown,
): Promise<ApiRequestLogRow | null> {
	void db;
	const id = normalizeString(requestId);
	if (!id || id.length > MAX_REQUEST_ID_LENGTH) return null;
	return getPrismaClient().api_request_logs.findUnique({ where: { id } });
}

export function stringifyTraceJson(value: unknown): string | null {
	if (value === undefined) return null;
	let json = "";
	try {
		json = JSON.stringify(value);
	} catch {
		try {
			json = JSON.stringify(String(value));
		} catch {
			json = "";
		}
	}
	if (!json) return null;
	if (json.length <= MAX_TRACE_CHARS) return json;
	const preview = json.slice(0, MAX_TRACE_CHARS);
	return JSON.stringify({
		truncated: true,
		originalLength: json.length,
		preview,
	});
}

export async function insertApiRequestLog(
	db: PrismaClient,
	input: {
		id: string;
		userId?: string | null;
		apiKeyId?: string | null;
		method: string;
		path: string;
		status?: number | null;
		stage?: string | null;
		aborted?: boolean;
		startedAt: string;
		finishedAt: string;
		durationMs: number;
		traceJson?: string | null;
		nowIso: string;
	},
): Promise<void> {
	void db;
	const id = normalizeString(input.id);
	if (!id) return;

	const userId = normalizeString(input.userId ?? null);
	const apiKeyId = normalizeString(input.apiKeyId ?? null);
	const method = normalizeString(input.method) || "UNKNOWN";
	const path = normalizeString(input.path) || "/";
	const status = normalizeStatus(input.status ?? null);
	const stage = normalizeString(input.stage ?? null);
	const aborted = input.aborted ? 1 : 0;
	const startedAt = normalizeString(input.startedAt) || input.nowIso;
	const finishedAt = normalizeString(input.finishedAt) || input.nowIso;
	const durationMs =
		typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
			? Math.max(0, Math.round(input.durationMs))
			: null;
	const traceJson = normalizeString(input.traceJson ?? null);
	const nowIso = input.nowIso;

	await getPrismaClient().api_request_logs.create({
		data: {
			id,
			user_id: userId,
			api_key_id: apiKeyId,
			method,
			path,
			status,
			stage,
			aborted,
			started_at: startedAt,
			finished_at: finishedAt,
			duration_ms: durationMs,
			trace_json: traceJson,
			created_at: nowIso,
			updated_at: nowIso,
		},
	});
}

export async function listApiRequestLogs(
	db: PrismaClient,
	input: {
		sinceIso: string;
		limit: number;
		pathPrefix?: string | null;
	},
): Promise<ApiRequestLogRow[]> {
	void db;
	const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
	const sinceIso = normalizeString(input.sinceIso) || new Date(0).toISOString();
	const pathPrefix = normalizeString(input.pathPrefix ?? null);

	return getPrismaClient().api_request_logs.findMany({
		where: {
			started_at: { gte: sinceIso },
			...(pathPrefix ? { path: { startsWith: pathPrefix } } : {}),
		},
		orderBy: { started_at: "desc" },
		take: limit,
	});
}

// —— EXP-92 OBS-03/OBS-04（design §5.4 / api-contract §3.3-§3.4）——
// 旧 listApiRequestLogs 与 GET /stats/requests 不受影响（BR-9）。

export type ApiRequestLogPageInput = {
	page: number;
	pageSize: number;
	sinceIso?: string | null;
	untilIso?: string | null;
	method?: string | null;
	statusClass?: "2xx" | "4xx" | "5xx" | null;
	pathPrefix?: string | null;
	userId?: string | null;
	abortedOnly?: boolean;
	slowOnly?: boolean;
	slowThresholdMs?: number;
};

export type ApiRequestLogPageRow = Pick<
	ApiRequestLogRow,
	| "id"
	| "user_id"
	| "api_key_id"
	| "method"
	| "path"
	| "status"
	| "stage"
	| "aborted"
	| "started_at"
	| "finished_at"
	| "duration_ms"
>;

export type ApiRequestLogPageResult = {
	items: ApiRequestLogPageRow[];
	total: number;
};

/** 列表投影（S-1）：10 字段全列，不含 trace_json 大字段（仅详情返回） */
const API_REQUEST_LOG_PAGE_PROJECTION = {
	id: true,
	user_id: true,
	api_key_id: true,
	method: true,
	path: true,
	status: true,
	stage: true,
	aborted: true,
	started_at: true,
	finished_at: true,
	duration_ms: true,
} as const;

function statusClassRange(statusClass: "2xx" | "4xx" | "5xx"): { gte?: number; lte?: number } {
	switch (statusClass) {
		case "2xx":
			return { gte: 200, lte: 299 };
		case "4xx":
			return { gte: 400, lte: 499 };
		case "5xx":
			return { gte: 500 };
	}
}

export async function listApiRequestLogsPage(
	db: PrismaClient,
	input: ApiRequestLogPageInput,
): Promise<ApiRequestLogPageResult> {
	void db;
	// 路由层已校验（page≥1；pageSize 1..500 越界取边界值）；repo 防御性钳制
	const page = Math.max(1, Math.floor(Number(input.page) || 1));
	const pageSize = Math.min(500, Math.max(1, Math.floor(Number(input.pageSize) || 100)));

	const sinceIso = normalizeString(input.sinceIso ?? null);
	const untilIso = normalizeString(input.untilIso ?? null);
	const startedAt: { gte?: string; lt?: string } = {};
	if (sinceIso) startedAt.gte = sinceIso;
	if (untilIso) startedAt.lt = untilIso;

	const method = normalizeString(input.method ?? null);
	const pathPrefix = normalizeString(input.pathPrefix ?? null);
	const userId = normalizeString(input.userId ?? null);
	const slowThresholdMs =
		typeof input.slowThresholdMs === "number" && Number.isFinite(input.slowThresholdMs)
			? Math.max(0, Math.trunc(input.slowThresholdMs))
			: 0;

	const where = {
		...(Object.keys(startedAt).length ? { started_at: startedAt } : {}),
		...(method ? { method } : {}),
		...(input.statusClass ? { status: statusClassRange(input.statusClass) } : {}),
		...(pathPrefix ? { path: { startsWith: pathPrefix } } : {}),
		...(userId ? { user_id: userId } : {}),
		...(input.abortedOnly ? { aborted: 1 } : {}),
		// 慢口径随当前阈值（FR-R4/R7）：duration_ms >= slowThresholdMs
		...(input.slowOnly && slowThresholdMs > 0 ? { duration_ms: { gte: slowThresholdMs } } : {}),
	};

	const prisma = getPrismaClient();
	const [items, total] = await Promise.all([
		prisma.api_request_logs.findMany({
			select: API_REQUEST_LOG_PAGE_PROJECTION,
			where,
			orderBy: { started_at: "desc" },
			skip: (page - 1) * pageSize,
			take: pageSize,
		}),
		prisma.api_request_logs.count({ where }),
	]);
	return { items: items as ApiRequestLogPageRow[], total };
}

export type ApiRequestLogDetail = {
	id: string;
	userId: string | null;
	apiKeyId: string | null;
	method: string;
	path: string;
	status: number | null;
	stage: string | null;
	aborted: boolean;
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	trace: unknown;
};

/** trace_json 解析：截断包装 {truncated, originalLength, preview} 原样带回（BR-3）；解析失败为 null */
export function parseTraceJson(raw: string | null): unknown {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed ?? null;
	} catch {
		return null;
	}
}

/** 详情端点（OBS-04，兼按 ID 精确查询 D10）：主键等值查询，未命中返回 null（404 语义） */
export async function getRequestLogDetail(
	db: PrismaClient,
	id: string,
): Promise<ApiRequestLogDetail | null> {
	void db;
	const requestId = normalizeString(id);
	if (!requestId) return null;
	const row = await getPrismaClient().api_request_logs.findUnique({
		where: { id: requestId },
	});
	if (!row) return null;
	return {
		id: row.id,
		userId: row.user_id,
		apiKeyId: row.api_key_id,
		method: row.method,
		path: row.path,
		status: row.status,
		stage: row.stage,
		aborted: row.aborted === 1,
		startedAt: row.started_at,
		finishedAt: row.finished_at || row.started_at,
		durationMs: typeof row.duration_ms === "number" ? row.duration_ms : 0,
		trace: parseTraceJson(row.trace_json),
	};
}

import { Hono } from "hono";
import { resolveAuth, tryGetUserDbAuthState } from "../../middleware/auth";
import { getPrismaClient } from "../../platform/node/prisma";
import {
	API_BOOT_TIME_ISO,
	readRuntimeBuildVersionMeta,
	readRuntimeUptimeMs,
} from "../../platform/node/runtime-build-meta";
import { getRuntimeLifecycleStatus } from "../../platform/node/runtime-lifecycle";
import { getSharedRedis } from "../../platform/redis-shared";
import type { AppContext, AppEnv } from "../../types";
import { getRequestLogDetail, listApiRequestLogsPage } from "./request-logs.repo";
import {
	parseMetricsWindow,
	readRequestMetricsSeries,
	resolveSlowThresholdMs,
} from "./request-metrics";
import {
	readErrorLogPolicyWithNodeFallback,
	readRecentErrorLogCounts,
	toErrorLogMetaView,
} from "./error-log-policy";
import {
	listTasksByRequestId,
	resolveRequestIdByMuseTaskId,
	resolveRequestIdByVendorTaskId,
} from "./task-mapping.repo";

/**
 * EXP-92 /admin/observability 路由组（design §5 / api-contract §2.1）。
 * 守卫复制 muse-pool 模式（D1/BR-1）：no-store、未登录 401、非 admin 403；
 * 全组严格只读（BR-5），响应头 Cache-Control: no-store。
 */

export const observabilityRouter = new Hono<AppEnv>();

observabilityRouter.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	const auth = await resolveAuth(c);
	if (!auth) {
		return c.json({ error: "请先登录", code: "unauthorized" }, 401);
	}
	const user = await tryGetUserDbAuthState(c.env.DB, auth.payload.sub);
	if (!user || user.role !== "admin" || user.disabled || user.deletedAt || auth.payload.guest) {
		return c.json({ error: "需要管理员权限", code: "forbidden" }, 403);
	}
	c.set("userId", auth.payload.sub);
	return next();
});

function invalidQuery(c: AppContext) {
	return c.json({ error: "Invalid query", code: "invalid_query" }, 400);
}

// —— OBS-01 健康探针（design §5.2 / api-contract §3.1）——

const PROBE_TIMEOUT_DEFAULT_MS = 3_000;
const MUSE2API_BASE_FALLBACK = "http://127.0.0.1:18610";
const AGENTS_BRIDGE_BASE_FALLBACK = "http://127.0.0.1:8799";

type ProbeStatus = "ok" | "degraded" | "error" | "timeout" | "not_configured";

type ProbeTarget = {
	key: string;
	label: string;
	kind: "liveness" | "readiness";
	status: ProbeStatus;
	latencyMs: number | null;
	detail: Record<string, unknown> | null;
	checkedAt: string;
};

type ProbeOutcome = {
	status: ProbeStatus;
	detail?: Record<string, unknown> | null;
	/** 探测自身计时（如 redis 未配置 → null）；缺省用整段耗时 */
	latencyMs?: number | null;
};

type ProbeSpec = {
	key: string;
	label: string;
	kind: "liveness" | "readiness";
	probe: (signal: AbortSignal) => Promise<ProbeOutcome>;
};

function readProbeTimeoutMs(): number {
	const raw = process.env.OBSERVABILITY_PROBE_TIMEOUT_MS;
	const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : PROBE_TIMEOUT_DEFAULT_MS;
}

function resolveBaseUrl(raw: unknown, fallback: string): string {
	const s = String(raw ?? "").trim().replace(/\/+$/, "");
	return s || fallback;
}

function muse2ApiBaseUrl(): string {
	return resolveBaseUrl(
		process.env.MUSE2API_BASE_URL,
		MUSE2API_BASE_FALLBACK,
	);
}

function muse2ApiHeaders(): Record<string, string> | undefined {
	const apiKey = String(process.env.MUSE2API_API_KEY ?? "").trim();
	// healthz/readyz 免鉴权，带头无害（design §5.2）
	return apiKey ? { "x-api-key": apiKey } : undefined;
}

function agentsBridgeBaseUrl(): string {
	return resolveBaseUrl(
		process.env.AGENTS_BRIDGE_BASE_URL,
		AGENTS_BRIDGE_BASE_FALLBACK,
	);
}

async function fetchJsonForProbe(
	url: string,
	signal: AbortSignal,
	headers?: Record<string, string>,
): Promise<unknown> {
	const res = await fetch(url, { signal, headers, redirect: "manual" });
	if (!res.ok) throw new Error(`http_status_${res.status}`);
	try {
		return await res.json();
	} catch {
		throw new Error("invalid_json");
	}
}

function toIntOrZero(value: unknown): number {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/**
 * 单目标执行：Promise.race 超时（3s 常量 + env 覆盖），超时目标不阻塞整轮
 * （KPI-3 roundMs ≤ 5000）；超时 latencyMs = 超时上限值；error/timeout 目标 detail=null。
 */
async function executeProbe(spec: ProbeSpec, timeoutMs: number): Promise<ProbeTarget> {
	const startedAt = Date.now();
	const controller = new AbortController();
	let timedOut = false;
	let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
	const timeoutPromise = new Promise<never>((_, reject) => {
		timeoutTimer = setTimeout(() => {
			timedOut = true;
			try {
				controller.abort();
			} catch {
				// ignore
			}
			reject(new Error("probe_timeout"));
		}, timeoutMs);
		(timeoutTimer as unknown as { unref?: () => void })?.unref?.();
	});
	timeoutPromise.catch(() => undefined);

	const buildTarget = (
		status: ProbeStatus,
		latencyMs: number | null,
		detail: Record<string, unknown> | null,
	): ProbeTarget => ({
		key: spec.key,
		label: spec.label,
		kind: spec.kind,
		status,
		latencyMs,
		detail,
		checkedAt: new Date().toISOString(),
	});

	try {
		const probePromise = spec.probe(controller.signal);
		probePromise.catch(() => undefined); // 防落败分支 unhandled rejection
		const outcome = await Promise.race([probePromise, timeoutPromise]);
		const latency =
			outcome.latencyMs === undefined
				? Math.max(0, Date.now() - startedAt)
				: outcome.latencyMs;
		return buildTarget(outcome.status, latency, outcome.detail ?? null);
	} catch {
		return timedOut
			? buildTarget("timeout", timeoutMs, null)
			: buildTarget("error", Math.max(0, Date.now() - startedAt), null);
	} finally {
		if (timeoutTimer) clearTimeout(timeoutTimer);
	}
}

async function probeMuse2ApiLiveness(signal: AbortSignal): Promise<ProbeOutcome> {
	const body = (await fetchJsonForProbe(
		`${muse2ApiBaseUrl()}/healthz`,
		signal,
		muse2ApiHeaders(),
	)) as { status?: unknown; time?: unknown } | null;
	if (body?.status !== "ok") throw new Error("muse2api healthz status not ok");
	const time = Number(body.time);
	return {
		status: "ok",
		detail: Number.isFinite(time) ? { time: Math.trunc(time) } : null,
	};
}

async function probeMuse2ApiReadiness(signal: AbortSignal): Promise<ProbeOutcome> {
	const body = (await fetchJsonForProbe(
		`${muse2ApiBaseUrl()}/readyz`,
		signal,
		muse2ApiHeaders(),
	)) as { status?: unknown; accounts?: unknown; browser_running?: unknown } | null;
	if (body?.status !== "ready" && body?.status !== "no_account") {
		throw new Error("muse2api readyz status not recognized");
	}
	return {
		status: body.status === "ready" ? "ok" : "degraded",
		detail: {
			accounts: toIntOrZero(body.accounts),
			browser_running: body.browser_running === true,
		},
	};
}

/** 进程内直读（D4）：能响应本端点即存活，恒 ok；字段与 /health/version 完全一致 */
function probeTapcanvasApiLiveness(): ProbeOutcome {
	const meta = readRuntimeBuildVersionMeta();
	return {
		status: "ok",
		detail: {
			version: meta.version,
			gitHash: meta.gitHash,
			buildTime: meta.buildTime,
			bootTime: API_BOOT_TIME_ISO,
			pid: meta.pid,
			uptimeMs: readRuntimeUptimeMs(),
		},
	};
}

function probeTapcanvasApiReadiness(): ProbeOutcome {
	const lifecycle = getRuntimeLifecycleStatus();
	return {
		status: lifecycle.ready === true ? "ok" : "error",
		detail: { lifecycle },
	};
}

async function probePostgresql(): Promise<ProbeOutcome> {
	const startedAt = Date.now();
	await getPrismaClient().$queryRaw`SELECT 1`;
	return { status: "ok", detail: { latencyMs: Math.max(0, Date.now() - startedAt) } };
}

async function probeRedis(): Promise<ProbeOutcome> {
	const redis = getSharedRedis();
	// 实例为 null → not_configured（非错误态；latencyMs 恒 null）
	if (!redis) return { status: "not_configured", detail: null, latencyMs: null };
	const startedAt = Date.now();
	const pong = await redis.ping();
	if (pong !== "PONG") throw new Error(`unexpected ping reply: ${String(pong)}`);
	return { status: "ok", detail: { latencyMs: Math.max(0, Date.now() - startedAt) } };
}

async function probeAgentsBridge(signal: AbortSignal): Promise<ProbeOutcome> {
	const body = (await fetchJsonForProbe(
		`${agentsBridgeBaseUrl()}/health`,
		signal,
	)) as Record<string, unknown> | null;
	if (body?.ok !== true) throw new Error("agents-bridge health not ok");
	const detail: Record<string, unknown> =
		typeof body === "object" && body !== null ? { ...body } : {};
	delete detail.ok; // 上游 /health 原样，不含 ok
	return { status: "ok", detail };
}

observabilityRouter.get("/health", async (c) => {
	const timeoutMs = readProbeTimeoutMs();
	const roundStartedAt = Date.now();
	const specs: ProbeSpec[] = [
		{ key: "muse2api_liveness", label: "muse2api 存活", kind: "liveness", probe: probeMuse2ApiLiveness },
		{ key: "muse2api_readiness", label: "muse2api 就绪", kind: "readiness", probe: probeMuse2ApiReadiness },
		{ key: "tapcanvas_api_liveness", label: "tapcanvas-api 存活", kind: "liveness", probe: async () => probeTapcanvasApiLiveness() },
		{ key: "tapcanvas_api_readiness", label: "tapcanvas-api 就绪", kind: "readiness", probe: async () => probeTapcanvasApiReadiness() },
		{ key: "postgresql", label: "PostgreSQL", kind: "liveness", probe: async () => probePostgresql() },
		{ key: "redis", label: "Redis", kind: "liveness", probe: async () => probeRedis() },
		{ key: "agents_bridge", label: "agents-bridge", kind: "liveness", probe: probeAgentsBridge },
	];
	// 探测即读（D5）：全目标并发，单目标异常不影响其余目标（AC-7）
	const settled = await Promise.allSettled(specs.map((spec) => executeProbe(spec, timeoutMs)));
	const targets: ProbeTarget[] = settled.map((result, i) => {
		if (result.status === "fulfilled") return result.value;
		const spec = specs[i]!;
		return {
			key: spec.key,
			label: spec.label,
			kind: spec.kind,
			status: "error",
			latencyMs: Math.max(0, Date.now() - roundStartedAt),
			detail: null,
			checkedAt: new Date().toISOString(),
		};
	});
	return c.json({
		checkedAt: new Date().toISOString(),
		roundMs: Math.max(0, Date.now() - roundStartedAt),
		targets,
	});
});

// —— OBS-02 请求分钟桶趋势（design §5.3 / api-contract §3.2）——

observabilityRouter.get("/metrics/requests", async (c) => {
	const window = parseMetricsWindow(c.req.query("window"));
	if (!window) return invalidQuery(c);
	const slowThresholdMs = resolveSlowThresholdMs((c.env as Record<string, unknown>)?.REQUEST_TRACE_SLOW_MS);
	const series = await readRequestMetricsSeries({ window, slowThresholdMs });
	return c.json(series);
});

// —— OBS-03 请求日志列表（design §5.4 / api-contract §3.3）——

type ListRange = "1h" | "24h" | "7d";

function parseListRange(raw: string | undefined): ListRange | null | undefined {
	if (raw === undefined || raw === "") return undefined; // 未传
	if (raw === "1h" || raw === "24h" || raw === "7d") return raw;
	return null; // 非法
}

/** ISO 8601 校验：必须带日期头（YYYY-MM-DD…），Date.parse 可解析 */
function parseIsoDate(raw: string): Date | null {
	if (!/^\d{4}-\d{2}-\d{2}/.test(raw.trim())) return null;
	const t = Date.parse(raw.trim());
	return Number.isFinite(t) ? new Date(t) : null;
}

const RANGE_SPAN_MS: Record<ListRange, number> = {
	"1h": 3_600_000,
	"24h": 24 * 3_600_000,
	"7d": 7 * 24 * 3_600_000,
};

function parsePageParam(raw: string | undefined): { value: number } | { error: true } {
	if (raw === undefined || raw === "") return { value: 1 };
	const n = Number(raw);
	if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return { error: true };
	return { value: n };
}

function parsePageSizeParam(raw: string | undefined): { value: number } | { error: true } {
	if (raw === undefined || raw === "") return { value: 100 };
	const n = Number(raw);
	// 非数字/非整数 → 400；数字越界取边界值（BR-6 / CASE-026 口径）
	if (!Number.isFinite(n) || !Number.isInteger(n)) return { error: true };
	return { value: Math.min(500, Math.max(1, n)) };
}

function parseFlagParam(raw: string | undefined): boolean {
	return raw === "true" || raw === "1"; // 其他值视为未传
}

observabilityRouter.get("/request-logs", async (c) => {
	const range = parseListRange(c.req.query("range"));
	if (range === null) return invalidQuery(c);

	const sinceRaw = c.req.query("since");
	const untilRaw = c.req.query("until");
	const since = sinceRaw ? parseIsoDate(sinceRaw) : null;
	if (sinceRaw && !since) return invalidQuery(c);
	const until = untilRaw ? parseIsoDate(untilRaw) : null;
	if (untilRaw && !until) return invalidQuery(c);
	if (since && until && since.getTime() >= until.getTime()) return invalidQuery(c);

	// S-2 时间参数裁决：显式 since+until > 显式 range > 默认 range=24h；
	// 单边传参不触发默认值（另一边不设界）。
	let sinceIso: string | null = null;
	let untilIso: string | null = null;
	if (since || until) {
		sinceIso = since ? since.toISOString() : null;
		untilIso = until ? until.toISOString() : null;
	} else {
		const span = RANGE_SPAN_MS[range ?? "24h"];
		const nowMs = Date.now();
		sinceIso = new Date(nowMs - span).toISOString();
		untilIso = new Date(nowMs).toISOString();
	}

	const statusClassRaw = c.req.query("statusClass");
	let statusClass: "2xx" | "4xx" | "5xx" | null = null;
	if (statusClassRaw) {
		if (statusClassRaw === "2xx" || statusClassRaw === "4xx" || statusClassRaw === "5xx") {
			statusClass = statusClassRaw;
		} else {
			return invalidQuery(c);
		}
	}

	const methodRaw = c.req.query("method");
	const method = methodRaw && methodRaw.trim() ? methodRaw.trim().toUpperCase() : null;
	const pathPrefixRaw = c.req.query("pathPrefix");
	const pathPrefix = pathPrefixRaw && pathPrefixRaw.length ? pathPrefixRaw : null;
	const userIdRaw = c.req.query("userId");
	const userId = userIdRaw && userIdRaw.length ? userIdRaw : null;

	const pageParsed = parsePageParam(c.req.query("page"));
	if ("error" in pageParsed) return invalidQuery(c);
	const pageSizeParsed = parsePageSizeParam(c.req.query("pageSize"));
	if ("error" in pageSizeParsed) return invalidQuery(c);

	const slowThresholdMs = resolveSlowThresholdMs((c.env as Record<string, unknown>)?.REQUEST_TRACE_SLOW_MS);
	const result = await listApiRequestLogsPage(c.env.DB, {
		page: pageParsed.value,
		pageSize: pageSizeParsed.value,
		sinceIso,
		untilIso,
		method,
		statusClass,
		pathPrefix,
		userId,
		abortedOnly: parseFlagParam(c.req.query("abortedOnly")),
		slowOnly: parseFlagParam(c.req.query("slowOnly")),
		slowThresholdMs,
	});

	// S-1 投影：恒 10 字段（禁止增删改名）；不含 trace（大字段仅详情返回）
	const items = result.items.map((row) => ({
		id: row.id,
		startedAt: row.started_at,
		method: row.method,
		path: row.path,
		status: row.status,
		durationMs: row.duration_ms,
		aborted: row.aborted === 1,
		stage: row.stage,
		userId: row.user_id,
		apiKeyId: row.api_key_id,
	}));

	// EXP-94 Δ1（OBS-03 增量，api-contract §3.1）：meta 增补 errorLog——前三项为当前
	// 生效配置值（EC-94-01：sampleRate4xx 输出 0-1 小数），后两项为最近 60 分钟观测
	// 计数聚合（Redis 分钟桶求和；未配置/读失败恒 0，诚实降级非错误态）。
	// DEF-94-01：Node 形态（createNodeWorkerEnv 选定键投影不含 REQUEST_LOG_* 三键）
	// 必须值级回退 process.env；与 requestTrace 落库中间件共用同一读取函数（口径一致）。
	const errorLogPolicy = readErrorLogPolicyWithNodeFallback(
		(c.env as Record<string, unknown>) ?? null,
	);
	const errorLogMetaView = toErrorLogMetaView(errorLogPolicy);
	const { droppedRecent, persistFailedRecent } = await readRecentErrorLogCounts();

	return c.json({
		items,
		page: pageParsed.value,
		pageSize: pageSizeParsed.value,
		total: result.total,
		meta: {
			slowThresholdMs,
			errorLog: {
				enabled: errorLogMetaView.enabled,
				sampleRate4xx: errorLogMetaView.sampleRate4xx,
				rateLimitPerMin: errorLogMetaView.rateLimitPerMin,
				droppedRecent,
				persistFailedRecent,
			},
		},
	});
});

// —— OBS-04 请求日志详情（兼按 ID 精确查询，D10 / api-contract §3.4）——

observabilityRouter.get("/request-logs/:id", async (c) => {
	const id = c.req.param("id");
	if (!id) {
		return c.json({ error: "Invalid request", code: "invalid_request" }, 400);
	}
	const detail = await getRequestLogDetail(c.env.DB, id);
	if (!detail) {
		// 404 = 未命中（含未落库、已过保留期、非请求 ID）——FR-R6 空态引导触发信号
		return c.json({ error: "未找到该请求日志", code: "request_log_not_found" }, 404);
	}
	return c.json(detail);
});

// —— EXP-94 OBS-05 按 requestId 精查任务映射（api-contract §3.2）——

observabilityRouter.get("/tasks/by-request/:requestId", async (c) => {
	const requestId = c.req.param("requestId");
	if (!requestId) {
		// 防御性定义（路径参数缺失，续 OBS-04 口径）；正常路由不缺参
		return c.json({ error: "Invalid request", code: "invalid_request" }, 400);
	}
	const tasks = await listTasksByRequestId(requestId);
	// EC-94-02：恒 200——空数组即「无映射」诚实态（历史行 request_id 为 NULL），
	// 不使用 404（与 OBS-04 的 404 语义刻意不同）
	return c.json({ tasks });
});

// —— EXP-94 OBS-06 按 taskId 解析触发 requestId（api-contract §3.3）——

observabilityRouter.get("/requests/by-task", async (c) => {
	const source = c.req.query("source");
	const taskId = c.req.query("taskId");
	// EC-94-04 前置校验：source 非法枚举 / taskId 缺失 → 400 invalid_query
	if (source !== "muse" && source !== "vendor") return invalidQuery(c);
	if (!taskId) return invalidQuery(c);

	const resolved = source === "vendor"
		? { mapped: true, requestId: await resolveRequestIdByVendorTaskId(taskId) }
		: await resolveRequestIdByMuseTaskId(taskId);

	if (!resolved.mapped) {
		// 形态三：muse tid 在 vendor_task_refs 无 pid 记录（非平台链路触发）→
		// not_mapped 为业务字段值（HTTP 200），不是 HTTP 错误（BR-94-7）
		return c.json({ requestId: null, reason: "not_mapped" });
	}
	// 形态一（命中）/ 形态二（映射列 NULL，历史任务——无 reason 字段）
	return c.json({ requestId: resolved.requestId });
});

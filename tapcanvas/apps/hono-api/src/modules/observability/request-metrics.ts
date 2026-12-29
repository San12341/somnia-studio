import { getSharedRedis } from "../../platform/redis-shared";

/**
 * EXP-92 OBS-02 请求分钟桶指标（design §5.3 / api-contract §3.2）。
 *
 * 写入侧：requestTrace finally 内 fire-and-forget（无 await、失败静默丢弃，R1）。
 * 桶 key `metrics:req:{yyyyMMddHHmm}` 为 UTC 分钟（BR-7），按请求开始分钟归属
 * （跨分钟请求不拆分）；TTL 7 天滑动续期，覆盖 7d 查询窗。
 *
 * 读取侧：窗口 1h/24h/7d/today，缺桶按 0 计；REDIS_URL 未设 → dataSource
 * "unconfigured"（空态文案「聚合数据源未配置」，非错误态）。
 */

export type MetricsWindow = "1h" | "24h" | "7d" | "today";

export type RequestMetricsPoint = {
	/** ISO UTC（分钟或小时对齐） */
	t: string;
	total: number;
	error: number;
	abort: number;
	slow: number;
};

export type RequestMetricsSummary = {
	total: number;
	error: number;
	abort: number;
	slow: number;
	/** (error + abort) / total，total=0 时为 0，固定 4 位小数（Q-2） */
	errorRate: number;
};

export type RequestMetricsSeries = {
	window: MetricsWindow;
	granularity: "minute" | "hour";
	fromIso: string;
	toIso: string;
	points: RequestMetricsPoint[];
	summary: RequestMetricsSummary;
	dataSource: "redis" | "unconfigured";
};

/** 与 ioredis pipeline 结构兼容的最小接口（测试可注入内存 mock） */
export type MetricsRedisLike = {
	pipeline: () => {
		hincrby: (key: string, field: string, by: number) => unknown;
		expire: (key: string, seconds: number) => unknown;
		hgetall: (key: string) => unknown;
		exec: () => Promise<Array<[Error | null, unknown] | null> | null>;
	};
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const BUCKET_TTL_SECONDS = 604_800; // 7 天滑动，覆盖 7d 查询窗
const READ_BATCH_SIZE = 500; // design R2：pipeline 分批读
const SLOW_THRESHOLD_DEFAULT_MS = 30_000;
const MAX_TODAY_POINTS = 1440;

export const METRICS_KEY_PREFIX = "metrics:req:";

/** 慢阈值解析：正数取整生效，否则默认 30000（与 requestTrace 既有语义一致） */
export function readSlowThresholdMs(raw: unknown): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (Number.isFinite(n) && n > 0) return Math.max(0, Math.floor(n));
	return SLOW_THRESHOLD_DEFAULT_MS;
}

/**
 * 中间件与读取端共用的阈值来源（防漂移）：显式传入优先（c.env 注入），
 * 否则回退 process.env —— Node 运行时 c.env 只拷贝选定 key，不含本项。
 */
export function resolveSlowThresholdMs(envRaw: unknown): number {
	return readSlowThresholdMs(envRaw ?? process.env.REQUEST_TRACE_SLOW_MS);
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

export function metricsBucketKey(epochMs: number): string {
	const d = new Date(epochMs);
	return (
		`${METRICS_KEY_PREFIX}${d.getUTCFullYear()}` +
		`${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
		`${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}`
	);
}

function floorToMinute(ms: number): number {
	return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

function floorToHour(ms: number): number {
	return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function localMidnightMs(nowMs: number): number {
	const d = new Date(nowMs);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function parseMetricsWindow(raw: string | undefined | null): MetricsWindow | null {
	if (raw === undefined || raw === null || raw === "") return "24h";
	if (raw === "1h" || raw === "24h" || raw === "7d" || raw === "today") return raw;
	return null;
}

export type MetricsWindowPlan = {
	granularity: "minute" | "hour";
	fromMs: number;
	toMs: number;
	/** 每个输出点与其覆盖的分钟桶（minute 粒度 1 桶/点，7d 小时点聚合 60 桶） */
	buckets: Array<{ pointMs: number; keyMsList: number[] }>;
};

/**
 * 窗口规划：1h/24h → 分钟粒度恒 60/1440 点（末桶=当前分钟，向回铺满）；
 * 7d → 小时粒度恒 168 点（60 分钟桶求和，恒 168 点）；today → 本地时区当日
 * 00:00 → now，分钟粒度 ≤1440 点（design D8）。
 */
export function buildMetricsWindowPlan(window: MetricsWindow, nowMs: number): MetricsWindowPlan {
	if (window === "7d") {
		const lastHour = floorToHour(nowMs);
		const firstHour = lastHour - 167 * HOUR_MS;
		const buckets: MetricsWindowPlan["buckets"] = [];
		for (let h = firstHour; h <= lastHour; h += HOUR_MS) {
			const keyMsList: number[] = [];
			for (let m = h; m < h + HOUR_MS; m += MINUTE_MS) keyMsList.push(m);
			buckets.push({ pointMs: h, keyMsList });
		}
		return { granularity: "hour", fromMs: firstHour, toMs: nowMs, buckets };
	}
	const lastMinute = floorToMinute(nowMs);
	if (window === "today") {
		const firstMinute = floorToMinute(localMidnightMs(nowMs));
		const buckets: MetricsWindowPlan["buckets"] = [];
		for (let m = firstMinute; m <= lastMinute; m += MINUTE_MS) {
			buckets.push({ pointMs: m, keyMsList: [m] });
		}
		// 本地日跨分钟边界防御：恒 ≤1440 点（保留最近 1440 分钟）
		return {
			granularity: "minute",
			fromMs: firstMinute,
			toMs: nowMs,
			buckets: buckets.length > MAX_TODAY_POINTS ? buckets.slice(-MAX_TODAY_POINTS) : buckets,
		};
	}
	const count = window === "1h" ? 60 : 1440;
	const firstMinute = lastMinute - (count - 1) * MINUTE_MS;
	const buckets: MetricsWindowPlan["buckets"] = [];
	for (let m = firstMinute; m <= lastMinute; m += MINUTE_MS) {
		buckets.push({ pointMs: m, keyMsList: [m] });
	}
	return { granularity: "minute", fromMs: firstMinute, toMs: nowMs, buckets };
}

/**
 * OP-3 写入侧：pipeline HINCRBY 四字段 + EXPIRE 滑动续期。
 * 同步函数、无 await；Redis 未配置（getSharedRedis() 为 null）直接返回；
 * exec 失败静默吞掉 —— 永不影响请求路径。
 */
export function incrementRequestMetrics(
	input: { startedAtMs: number; status: number | null; aborted: boolean; isSlow: boolean },
	redis?: MetricsRedisLike | null,
): void {
	const client = redis !== undefined ? redis : getSharedRedis();
	if (!client) return;
	const key = metricsBucketKey(input.startedAtMs);
	const pipe = client.pipeline();
	pipe.hincrby(key, "total", 1);
	if (input.status !== null && input.status >= 500) pipe.hincrby(key, "error", 1);
	if (input.aborted) pipe.hincrby(key, "abort", 1);
	if (input.isSlow) pipe.hincrby(key, "slow", 1);
	pipe.expire(key, BUCKET_TTL_SECONDS);
	void pipe.exec().then(() => undefined).catch(() => undefined);
}

function toCount(value: unknown): number {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.trunc(n));
}

function zeroPoint(t: string): RequestMetricsPoint {
	return { t, total: 0, error: 0, abort: 0, slow: 0 };
}

/** 汇总口径（Q-2）：errorRate = (error+abort)/total，4 位小数 */
export function summarizePoints(points: RequestMetricsPoint[]): RequestMetricsSummary {
	let total = 0;
	let error = 0;
	let abort = 0;
	let slow = 0;
	for (const p of points) {
		total += p.total;
		error += p.error;
		abort += p.abort;
		slow += p.slow;
	}
	return {
		total,
		error,
		abort,
		slow,
		errorRate: total === 0 ? 0 : Number(((error + abort) / total).toFixed(4)),
	};
}

async function readBucketCounts(
	client: MetricsRedisLike,
	keys: string[],
): Promise<Map<string, Record<string, unknown>>> {
	const counts = new Map<string, Record<string, unknown>>();
	for (let offset = 0; offset < keys.length; offset += READ_BATCH_SIZE) {
		const batch = keys.slice(offset, offset + READ_BATCH_SIZE);
		const pipe = client.pipeline();
		for (const key of batch) pipe.hgetall(key);
		const results = await pipe.exec();
		const rows = Array.isArray(results) ? results : [];
		batch.forEach((key, i) => {
			const entry = rows[i];
			const value = Array.isArray(entry) ? entry[1] : undefined;
			counts.set(key, value && typeof value === "object" ? (value as Record<string, unknown>) : {});
		});
	}
	return counts;
}

/**
 * OP-3 读取侧。redis 显式注入 → dataSource "redis"；未注入时按 REDIS_URL 判定：
 * 未设 → "unconfigured"（points 恒 []）；已设但客户端暂不可用（冷却期）→
 * "redis" + 缺桶 0 计。命令异常不报错，按缺桶 0 计（R1）。
 */
export async function readRequestMetricsSeries(
	input: { window: MetricsWindow; nowMs?: number; slowThresholdMs: number },
	redis?: MetricsRedisLike | null,
): Promise<RequestMetricsSeries & { slowThresholdMs: number }> {
	const nowMs = input.nowMs ?? Date.now();
	const plan = buildMetricsWindowPlan(input.window, nowMs);
	const points = plan.buckets.map((b) => zeroPoint(new Date(b.pointMs).toISOString()));

	const provided = redis !== undefined;
	const client = provided ? redis : getSharedRedis();
	const urlSet = Boolean(String(process.env.REDIS_URL || "").trim());
	const dataSource: "redis" | "unconfigured" = provided || urlSet ? "redis" : "unconfigured";

	if (!client) {
		const summary = summarizePoints([]);
		return {
			window: input.window,
			granularity: plan.granularity,
			fromIso: new Date(plan.fromMs).toISOString(),
			toIso: new Date(plan.toMs).toISOString(),
			points: dataSource === "unconfigured" ? [] : points,
			summary,
			dataSource,
			slowThresholdMs: input.slowThresholdMs,
		};
	}

	let counts = new Map<string, Record<string, unknown>>();
	try {
		const keys = plan.buckets.flatMap((b) => b.keyMsList.map((ms) => metricsBucketKey(ms)));
		counts = await readBucketCounts(client, keys);
	} catch {
		// Redis 不可达：不报错，缺桶按 0 计（R1）
	}

	for (let i = 0; i < plan.buckets.length; i += 1) {
		const bucket = plan.buckets[i]!;
		for (const keyMs of bucket.keyMsList) {
			const hash = counts.get(metricsBucketKey(keyMs)) ?? {};
			points[i]!.total += toCount(hash.total);
			points[i]!.error += toCount(hash.error);
			points[i]!.abort += toCount(hash.abort);
			points[i]!.slow += toCount(hash.slow);
		}
	}

	return {
		window: input.window,
		granularity: plan.granularity,
		fromIso: new Date(plan.fromMs).toISOString(),
		toIso: new Date(plan.toMs).toISOString(),
		points,
		summary: summarizePoints(points),
		dataSource,
		slowThresholdMs: input.slowThresholdMs,
	};
}

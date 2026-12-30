import { getSharedRedis } from "../../platform/redis-shared";

/**
 * EXP-94 改进点 1：status ≥ 400 报错请求落库策略（design §3.1 / api-contract §3.1）。
 *
 * 三道闸门（顺序即短路顺序）：
 *   1. 总开关 REQUEST_LOG_ERROR_ENABLED（G1 定稿默认 true）；关闭 = 行为与现状完全一致。
 *   2. status 判定：status >= 400（null = 中断/无响应，已由 aborted 条件覆盖，不进本分支）。
 *   3. 采样 + 限频：
 *      - 5xx（含 599）：全量、不采样；
 *      - 4xx：确定性采样 hash(requestId) % 100 < REQUEST_LOG_4XX_SAMPLE_RATE（百分比，
 *        G1 定稿默认 25）；hash 用 requestId 而非随机数 → 同 ID 判定稳定（BR-94-3）；
 *      - B' 豁免（G1 决议，EC-94-06）：携带任务创建上下文的请求（同步注册点置位标记）
 *        豁免 4xx 采样判定（直通落库），不豁免限频；worker 请求不置位、不自豁免；
 *      - 限频：status≥400 全局进程内固定分钟窗计数（容量 REQUEST_LOG_ERROR_RATE_LIMIT_PER_MIN，
 *        G1 定稿默认 120 条/分钟），超限丢弃落库（stdout log_budget_dropped 留痕，BR-94-4）。
 *
 * 已命中 aborted || isSlow 的请求不进本策略（无条件落库，维持现状）。
 */

export const ERROR_LOG_ENABLED_DEFAULT = true;
export const ERROR_LOG_4XX_SAMPLE_RATE_DEFAULT_PERCENT = 25;
export const ERROR_LOG_RATE_LIMIT_PER_MIN_DEFAULT = 120;

export type ErrorLogPolicyConfig = {
	/** 总开关实际生效值（meta.errorLog.enabled 原样布尔） */
	enabled: boolean;
	/** 4xx 采样比例，百分比整数 0-100（meta.errorLog.sampleRate4xx = 值 / 100，EC-94-01） */
	sampleRate4xxPercent: number;
	/** status≥400 全局限频容量（条/分钟）（meta.errorLog.rateLimitPerMin 原样数值） */
	rateLimitPerMin: number;
};

function readBooleanEnv(raw: unknown): boolean | null {
	if (raw === undefined || raw === null) return null;
	if (typeof raw === "boolean") return raw;
	const s = String(raw).trim().toLowerCase();
	if (!s) return null;
	if (s === "true" || s === "1" || s === "on") return true;
	if (s === "false" || s === "0" || s === "off") return false;
	return null;
}

/** 缺省判据：undefined/null/空白串均视为未配置（Number("") === 0 陷阱防御） */
function isUnset(raw: unknown): boolean {
	if (raw === undefined || raw === null) return true;
	if (typeof raw === "string" && raw.trim() === "") return true;
	return false;
}

/** 百分比整数解析：非法回退默认；越界钳制到 0-100（防御性，负值=0 全不采、超 100=100 全采） */
function readPercentEnv(raw: unknown): number | null {
	if (isUnset(raw)) return null;
	const n = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isFinite(n)) return null;
	return Math.min(100, Math.max(0, Math.floor(n)));
}

function readPositiveIntEnv(raw: unknown): number | null {
	if (isUnset(raw)) return null;
	const n = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isFinite(n) || n <= 0) return null;
	return Math.floor(n);
}

/**
 * 策略读取：显式传入优先（c.env 注入），否则回退 process.env —— Node 运行时
 * c.env 只拷贝选定 key（与 resolveSlowThresholdMs 共享 helper 模式一致）。
 *
 * ⚠️ 回退为**对象级**（envRaw 整体为空才回退 process.env）：仅适用于传入
 * 完整 env 形态（如测试注入 / 云端全量拷贝）。Node 部署形态
 * （createNodeWorkerEnv 选定键投影，不含 REQUEST_LOG_* 三键且无兜底展开）
 * 传入非空 c.env 时本函数不会读 process.env —— 该形态必须改用
 * {@link readErrorLogPolicyWithNodeFallback} 值级回退（DEF-94-01）。
 */
export function readErrorLogPolicy(envRaw?: Record<string, unknown> | null): ErrorLogPolicyConfig {
	const env = envRaw ?? (process.env as unknown as Record<string, unknown>);
	const enabled = readBooleanEnv(env.REQUEST_LOG_ERROR_ENABLED);
	const sampleRate4xxPercent = readPercentEnv(env.REQUEST_LOG_4XX_SAMPLE_RATE);
	const rateLimitPerMin = readPositiveIntEnv(env.REQUEST_LOG_ERROR_RATE_LIMIT_PER_MIN);
	return {
		enabled: enabled ?? ERROR_LOG_ENABLED_DEFAULT,
		sampleRate4xxPercent:
			sampleRate4xxPercent ?? ERROR_LOG_4XX_SAMPLE_RATE_DEFAULT_PERCENT,
		rateLimitPerMin: rateLimitPerMin ?? ERROR_LOG_RATE_LIMIT_PER_MIN_DEFAULT,
	};
}

/** 策略三键（与 readErrorLogPolicy 读取项一一对应；node-env 投影清单不含） */
export const ERROR_LOG_ENV_KEYS = [
	"REQUEST_LOG_ERROR_ENABLED",
	"REQUEST_LOG_4XX_SAMPLE_RATE",
	"REQUEST_LOG_ERROR_RATE_LIMIT_PER_MIN",
] as const;

/**
 * Node 部署形态的策略读取（DEF-94-01 修复）：对三键逐键
 * `c.env?.KEY ?? process.env.KEY` 值级回退（与 resolveSlowThresholdMs 同法），
 * 再交给 readErrorLogPolicy 解析。node-env.ts 选定键投影清单不扩（维持投影
 * 语义，避免回归排查其它直读点），因此 Node 形态的 c.env 不含三键时仍能从
 * process.env 取到部署配置；meta 端点与落库中间件共用本函数，保证两处口径
 * 一致（禁止一处值级一处对象级）。
 */
export function readErrorLogPolicyWithNodeFallback(
	envRaw?: Record<string, unknown> | null,
): ErrorLogPolicyConfig {
	const merged: Record<string, unknown> = {};
	for (const key of ERROR_LOG_ENV_KEYS) {
		const value = envRaw?.[key] ?? process.env[key];
		if (value !== undefined) merged[key] = value;
	}
	return readErrorLogPolicy(merged);
}

/**
 * meta.errorLog 视图（EC-94-01）：sampleRate4xx 输出 0-1 比例小数（env 百分比 / 100）。
 */
export function toErrorLogMetaView(policy: ErrorLogPolicyConfig): {
	enabled: boolean;
	sampleRate4xx: number;
	rateLimitPerMin: number;
} {
	return {
		enabled: policy.enabled,
		sampleRate4xx: Number((policy.sampleRate4xxPercent / 100).toFixed(4)),
		rateLimitPerMin: policy.rateLimitPerMin,
	};
}

/**
 * 确定性采样哈希：FNV-1a 32 位 → 0-99 桶。同一 requestId 判定稳定
 * （重试/复查不漂移，BR-94-3）；跨进程/重启一致（纯字符串哈希，无随机数）。
 */
export function errorLog4xxSampleBucket(requestId: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < requestId.length; i += 1) {
		hash ^= requestId.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash % 100;
}

export type ErrorLogDecisionReason =
	| "ok"
	| "disabled"
	| "status_not_error"
	| "sampled_out"
	| "rate_limited";

export type ErrorLogDecision = {
	persist: boolean;
	reason: ErrorLogDecisionReason;
};

/** 限频器最小接口（测试可注入内存实现） */
export type ErrorLogRateLimiter = {
	/** 尝试消耗一个令牌；成功返回 true（已记账），超限返回 false（不记账） */
	tryConsume(nowMs: number): boolean;
};

function minuteWindowKey(nowMs: number): number {
	return Math.floor(nowMs / 60_000);
}

/**
 * 进程内固定分钟窗限频器（「条/分钟」语义：每自然分钟最多 capacity 条；时间源由
 * nowMs 注入，可确定性测试）。单实例部署（design R-5 / OP-6）；多实例升级为后续独立项。
 */
export function createErrorLogRateLimiter(capacityPerMin: number): ErrorLogRateLimiter {
	let consumed = 0;
	let windowKey = -1;
	return {
		tryConsume(nowMs: number): boolean {
			const key = minuteWindowKey(nowMs);
			if (windowKey !== key) {
				windowKey = key;
				consumed = 0;
			}
			if (consumed >= capacityPerMin) return false;
			consumed += 1;
			return true;
		},
	};
}

/** 模块级共享限频器（进程内全局兜底；配置变更时重建；测试经 resetErrorLogRateLimiter 重置） */
let sharedLimiter: ErrorLogRateLimiter | null = null;
let sharedLimiterCapacity = -1;

export function getSharedErrorLogRateLimiter(capacityPerMin: number): ErrorLogRateLimiter {
	if (!sharedLimiter || sharedLimiterCapacity !== capacityPerMin) {
		sharedLimiter = createErrorLogRateLimiter(capacityPerMin);
		sharedLimiterCapacity = capacityPerMin;
	}
	return sharedLimiter;
}

export function resetErrorLogRateLimiter(): void {
	sharedLimiter = null;
	sharedLimiterCapacity = -1;
}

export type ShouldPersistErrorInput = {
	/**
	 * 响应状态码；null（客户端中断/流式无响应）不进本分支——中断请求已由
	 * aborted 条件覆盖（design §3.1 闸 2），此处为防御性复判。
	 */
	status: number | null;
	requestId: string;
	policy: ErrorLogPolicyConfig;
	/** B' 豁免标记：同步注册点置位（task 创建上下文请求）；worker 请求不置位 */
	exempt4xxSampling?: boolean;
	/** 限频器（缺省用进程内共享实例） */
	rateLimiter?: ErrorLogRateLimiter;
	/** 时间源（可注入；缺省 Date.now()） */
	nowMs?: number;
};

/**
 * 三道闸门判定（纯逻辑；限频器为唯一有状态依赖，可注入）。
 * 注意：本函数仅对 status≥400 生效——aborted/slow 请求不经过本函数（无条件落库）。
 */
export function shouldPersistError(input: ShouldPersistErrorInput): ErrorLogDecision {
	// 闸 1：总开关
	if (!input.policy.enabled) return { persist: false, reason: "disabled" };
	// 闸 2：status 判定（null = 无响应，语义上归中断链路，不进报错落库分支）
	if (input.status === null || !(input.status >= 400)) {
		return { persist: false, reason: "status_not_error" };
	}
	// 闸 3a：采样（仅 4xx；5xx 全量不采样；B' 豁免仅跳过 4xx 采样，不豁免限频）
	if (input.status < 500 && !input.exempt4xxSampling) {
		const bucket = errorLog4xxSampleBucket(input.requestId);
		if (bucket >= input.policy.sampleRate4xxPercent) {
			return { persist: false, reason: "sampled_out" };
		}
	}
	// 闸 3b：限频（status≥400 全局兜底，含 5xx 洪峰与 B' 豁免请求）
	const limiter = input.rateLimiter ?? getSharedErrorLogRateLimiter(input.policy.rateLimitPerMin);
	const nowMs = input.nowMs ?? Date.now();
	if (!limiter.tryConsume(nowMs)) {
		return { persist: false, reason: "rate_limited" };
	}
	return { persist: true, reason: "ok" };
}

// —— 观测计数（NB-2）：Redis 分钟桶 fire-and-forget，与 incrementRequestMetrics 同型 ——

export const ERROR_LOG_METRICS_KEY_PREFIX = "metrics:reqlog:";

export type ErrorLogCounterKind = "dropped" | "persistfail";

export type ErrorLogCountersRedisLike = {
	pipeline: () => {
		hincrby: (key: string, field: string, by: number) => unknown;
		expire: (key: string, seconds: number) => unknown;
		hgetall: (key: string) => unknown;
		exec: () => Promise<Array<[Error | null, unknown] | null> | null>;
	};
};

/** 计数桶 TTL：48h ≥ 契约要求 24h（观察窗仅 60 分钟，TTL 冗余但满足下限） */
export const ERROR_LOG_BUCKET_TTL_SECONDS = 172_800;

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** 分钟桶 key：`metrics:reqlog:dropped:202612300758`（UTC 分钟，与 metrics:req: 同型） */
export function errorLogCounterBucketKey(kind: ErrorLogCounterKind, epochMs: number): string {
	const d = new Date(epochMs);
	return (
		`${ERROR_LOG_METRICS_KEY_PREFIX}${kind}:` +
		`${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
		`${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}`
	);
}

/**
 * 计数自增（fire-and-forget，无 await；Redis 未配置/写失败静默丢弃，不影响请求路径）。
 */
export function incrementErrorLogCounter(
	kind: ErrorLogCounterKind,
	epochMs: number,
	redis?: ErrorLogCountersRedisLike | null,
): void {
	const client = redis !== undefined
		? redis
		: (getSharedRedis() as unknown as ErrorLogCountersRedisLike | null);
	if (!client) return;
	const key = errorLogCounterBucketKey(kind, epochMs);
	const pipe = client.pipeline();
	pipe.hincrby(key, "count", 1);
	pipe.expire(key, ERROR_LOG_BUCKET_TTL_SECONDS);
	void pipe.exec().then(() => undefined).catch(() => undefined);
}

function toCount(value: unknown): number {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.trunc(n));
}

/**
 * 最近 60 分钟观测计数聚合（meta.errorLog.droppedRecent / persistFailedRecent）。
 * Redis 未配置 / 读失败 → 恒 0（诚实降级，非错误态）；缺桶按 0 计。
 */
export async function readRecentErrorLogCounts(
	options?: { nowMs?: number; minutes?: number; redis?: ErrorLogCountersRedisLike | null },
): Promise<{ droppedRecent: number; persistFailedRecent: number }> {
	const nowMs = options?.nowMs ?? Date.now();
	const minutes = Math.max(1, Math.min(1440, options?.minutes ?? 60));
	const client = options && options.redis !== undefined
		? options.redis
		: (getSharedRedis() as unknown as ErrorLogCountersRedisLike | null);
	if (!client) return { droppedRecent: 0, persistFailedRecent: 0 };

	const lastMinute = Math.floor(nowMs / 60_000);
	const kinds: ErrorLogCounterKind[] = ["dropped", "persistfail"];
	try {
		const pipe = client.pipeline();
		for (const kind of kinds) {
			for (let i = 0; i < minutes; i += 1) {
				pipe.hgetall(errorLogCounterBucketKey(kind, (lastMinute - i) * 60_000));
			}
		}
		const results = await pipe.exec();
		const rows = Array.isArray(results) ? results : [];
		const readSum = (offset: number): number => {
			let sum = 0;
			for (let i = 0; i < minutes; i += 1) {
				const entry = rows[offset + i];
				const value = Array.isArray(entry) ? entry[1] : undefined;
				if (value && typeof value === "object") {
					sum += toCount((value as Record<string, unknown>).count);
				}
			}
			return sum;
		};
		return {
			droppedRecent: readSum(0),
			persistFailedRecent: readSum(minutes),
		};
	} catch {
		// Redis 不可达：不报错，按 0 计（诚实降级）
		return { droppedRecent: 0, persistFailedRecent: 0 };
	}
}

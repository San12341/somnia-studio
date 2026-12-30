import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pipeline = {
	hincrby: vi.fn(),
	expire: vi.fn(),
	hgetall: vi.fn(),
	exec: vi.fn(),
};
const redis = {
	pipeline: vi.fn(() => pipeline),
};

import {
	ERROR_LOG_4XX_SAMPLE_RATE_DEFAULT_PERCENT,
	ERROR_LOG_ENABLED_DEFAULT,
	ERROR_LOG_METRICS_KEY_PREFIX,
	ERROR_LOG_RATE_LIMIT_PER_MIN_DEFAULT,
	createErrorLogRateLimiter,
	errorLog4xxSampleBucket,
	errorLogCounterBucketKey,
	incrementErrorLogCounter,
	readErrorLogPolicy,
	readErrorLogPolicyWithNodeFallback,
	readRecentErrorLogCounts,
	resetErrorLogRateLimiter,
	shouldPersistError,
	toErrorLogMetaView,
} from "./error-log-policy";

// G1 定稿默认值（api-contract §3.1：enabled=true / sampleRate 25% / 限频 120 条/分钟）
describe("readErrorLogPolicy defaults (G1 定稿值)", () => {
	it("defaults to enabled=true, sampleRate 25 percent, rateLimit 120 per min", () => {
		const policy = readErrorLogPolicy({});
		expect(policy).toEqual({
			enabled: ERROR_LOG_ENABLED_DEFAULT,
			sampleRate4xxPercent: ERROR_LOG_4XX_SAMPLE_RATE_DEFAULT_PERCENT,
			rateLimitPerMin: ERROR_LOG_RATE_LIMIT_PER_MIN_DEFAULT,
		});
		expect(policy.enabled).toBe(true);
		expect(policy.sampleRate4xxPercent).toBe(25);
		expect(policy.rateLimitPerMin).toBe(120);
	});

	it("parses explicit env overrides (percentage form, EC-94-01)", () => {
		const policy = readErrorLogPolicy({
			REQUEST_LOG_ERROR_ENABLED: "false",
			REQUEST_LOG_4XX_SAMPLE_RATE: "0",
			REQUEST_LOG_ERROR_RATE_LIMIT_PER_MIN: "60",
		});
		expect(policy.enabled).toBe(false);
		expect(policy.sampleRate4xxPercent).toBe(0);
		expect(policy.rateLimitPerMin).toBe(60);
	});

	it("clamps out-of-range sample rate and falls back on invalid values", () => {
		expect(readErrorLogPolicy({ REQUEST_LOG_4XX_SAMPLE_RATE: "150" }).sampleRate4xxPercent).toBe(100);
		expect(readErrorLogPolicy({ REQUEST_LOG_4XX_SAMPLE_RATE: "-5" }).sampleRate4xxPercent).toBe(0);
		expect(readErrorLogPolicy({ REQUEST_LOG_4XX_SAMPLE_RATE: "abc" }).sampleRate4xxPercent).toBe(25);
		expect(readErrorLogPolicy({ REQUEST_LOG_ERROR_RATE_LIMIT_PER_MIN: "0" }).rateLimitPerMin).toBe(120);
		expect(readErrorLogPolicy({ REQUEST_LOG_ERROR_ENABLED: "weird" }).enabled).toBe(true);
	});

	it("meta view converts percentage to 0-1 decimal (EC-94-01: 25 -> 0.25)", () => {
		expect(toErrorLogMetaView(readErrorLogPolicy({}))).toEqual({
			enabled: true,
			sampleRate4xx: 0.25,
			rateLimitPerMin: 120,
		});
		expect(toErrorLogMetaView(readErrorLogPolicy({ REQUEST_LOG_4XX_SAMPLE_RATE: "100" })).sampleRate4xx).toBe(1);
	});
});

describe("errorLog4xxSampleBucket determinism (BR-94-3)", () => {
	it("is stable for the same requestId across repeated calls", () => {
		const id = "9f2e1d7c-aaaa-bbbb-cccc-ddddeeeeffff";
		const first = errorLog4xxSampleBucket(id);
		for (let i = 0; i < 20; i += 1) {
			expect(errorLog4xxSampleBucket(id)).toBe(first);
		}
	});

	it("returns buckets within 0-99 for arbitrary ids", () => {
		for (let i = 0; i < 200; i += 1) {
			const bucket = errorLog4xxSampleBucket(`req-${i}`);
			expect(bucket).toBeGreaterThanOrEqual(0);
			expect(bucket).toBeLessThanOrEqual(99);
		}
	});
});

describe("shouldPersistError 三道闸门", () => {
	const basePolicy = { enabled: true, sampleRate4xxPercent: 25, rateLimitPerMin: 120 };
	const unlimited = createErrorLogRateLimiter(1_000_000);

	beforeEach(() => {
		resetErrorLogRateLimiter();
	});

	it("闸 1：总开关关闭 → 一律不落库（行为与现状一致）", () => {
		const policy = { ...basePolicy, enabled: false };
		expect(shouldPersistError({ status: 500, requestId: "r1", policy, rateLimiter: unlimited })).toEqual({
			persist: false,
			reason: "disabled",
		});
		expect(shouldPersistError({ status: 404, requestId: "r1", policy, rateLimiter: unlimited }).persist).toBe(false);
	});

	it("闸 2：null status / <400 → 不进报错分支（中断链路已由 aborted 覆盖）", () => {
		expect(shouldPersistError({ status: null, requestId: "r1", policy: basePolicy, rateLimiter: unlimited })).toEqual({
			persist: false,
			reason: "status_not_error",
		});
		expect(shouldPersistError({ status: 200, requestId: "r1", policy: basePolicy, rateLimiter: unlimited }).persist).toBe(false);
		expect(shouldPersistError({ status: 399, requestId: "r1", policy: basePolicy, rateLimiter: unlimited }).persist).toBe(false);
	});

	it("闸 3a：4xx 采样 rate=0 → 同 ID 稳定不命中；rate=100 → 全命中", () => {
		const rate0 = { ...basePolicy, sampleRate4xxPercent: 0 };
		const rate100 = { ...basePolicy, sampleRate4xxPercent: 100 };
		for (const id of ["a", "b", "c", "req-xyz", "9f2e1d7c"]) {
			expect(shouldPersistError({ status: 404, requestId: id, policy: rate0, rateLimiter: unlimited }).reason).toBe("sampled_out");
			expect(shouldPersistError({ status: 404, requestId: id, policy: rate100, rateLimiter: unlimited })).toEqual({
				persist: true,
				reason: "ok",
			});
		}
	});

	it("闸 3a：同一 requestId 采样判定稳定（重试/复查不漂移）", () => {
		const id = "sample-stability-check-id";
		const verdicts = new Set<number>();
		for (let i = 0; i < 50; i += 1) {
			const decision = shouldPersistError({ status: 402, requestId: id, policy: basePolicy, rateLimiter: unlimited });
			verdicts.add(decision.persist ? 1 : 0);
		}
		expect(verdicts.size).toBe(1);
	});

	it("闸 3a：5xx 全量、不采样（含 599）", () => {
		for (const status of [500, 502, 503, 599]) {
			const decision = shouldPersistError({ status, requestId: "never-sampled-id", policy: basePolicy, rateLimiter: unlimited });
			expect(decision).toEqual({ persist: true, reason: "ok" });
		}
	});

	it("B' 豁免：携带任务创建上下文的请求跳过 4xx 采样（直通限频）", () => {
		const rate0 = { ...basePolicy, sampleRate4xxPercent: 0 };
		const exemptId = "task-triggering-4xx-request";
		// 无豁免：rate=0 全部采样丢弃
		expect(shouldPersistError({ status: 404, requestId: exemptId, policy: rate0, rateLimiter: unlimited }).reason).toBe("sampled_out");
		// 有豁免：跳过采样 → 5xx 同链路直通
		expect(shouldPersistError({ status: 404, requestId: exemptId, policy: rate0, rateLimiter: unlimited, exempt4xxSampling: true })).toEqual({
			persist: true,
			reason: "ok",
		});
	});

	it("B' 豁免：仅豁免采样、不豁免限频（EC-94-06）", () => {
		const rate100 = { ...basePolicy, sampleRate4xxPercent: 100, rateLimitPerMin: 1 };
		const limiter = createErrorLogRateLimiter(1);
		// 第 1 条消耗唯一令牌
		expect(shouldPersistError({ status: 404, requestId: "r1", policy: rate100, rateLimiter: limiter, exempt4xxSampling: true }).persist).toBe(true);
		// 第 2 条豁免采样但限频兜底仍生效
		expect(shouldPersistError({ status: 404, requestId: "r2", policy: rate100, rateLimiter: limiter, exempt4xxSampling: true })).toEqual({
			persist: false,
			reason: "rate_limited",
		});
	});

	it("闸 3b：限频超限丢弃（120 容量，同分钟第 121 条 rate_limited）", () => {
		const limiter = createErrorLogRateLimiter(120);
		const nowMs = 1_760_000_000_000; // 固定时间源
		for (let i = 0; i < 120; i += 1) {
			expect(shouldPersistError({ status: 500, requestId: `burst-${i}`, policy: basePolicy, rateLimiter: limiter, nowMs }).persist).toBe(true);
		}
		expect(shouldPersistError({ status: 500, requestId: "burst-overflow", policy: basePolicy, rateLimiter: limiter, nowMs })).toEqual({
			persist: false,
			reason: "rate_limited",
		});
	});

	it("闸 3b：下一分钟窗口重置（窗口切换后恢复放行）", () => {
		const limiter = createErrorLogRateLimiter(1);
		const minute0 = 1_760_000_000_000;
		expect(shouldPersistError({ status: 500, requestId: "w0-a", policy: basePolicy, rateLimiter: limiter, nowMs: minute0 }).persist).toBe(true);
		expect(shouldPersistError({ status: 500, requestId: "w0-b", policy: basePolicy, rateLimiter: limiter, nowMs: minute0 }).reason).toBe("rate_limited");
		expect(shouldPersistError({ status: 500, requestId: "w1-a", policy: basePolicy, rateLimiter: limiter, nowMs: minute0 + 61_000 }).persist).toBe(true);
	});

	it("worker 请求不置位豁免标记 → 不自豁免（照常采样）", () => {
		const rate0 = { ...basePolicy, sampleRate4xxPercent: 0 };
		// worker synthetic context 无标记（exempt4xxSampling 缺省 false）
		expect(shouldPersistError({ status: 404, requestId: "worker-4xx", policy: rate0, rateLimiter: unlimited }).reason).toBe("sampled_out");
	});
});

describe("观测计数 Redis 分钟桶（NB-2）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		pipeline.exec.mockResolvedValue([]);
	});

	it("bucket key format: metrics:reqlog:{kind}:{yyyyMMddHHmm} (UTC)", () => {
		// 2026-12-30T07:58:12Z
		expect(errorLogCounterBucketKey("dropped", Date.parse("2026-12-30T07:58:12.000Z"))).toBe("metrics:reqlog:dropped:202612300758");
		expect(errorLogCounterBucketKey("persistfail", Date.parse("2026-12-30T07:58:12.000Z"))).toBe("metrics:reqlog:persistfail:202612300758");
		expect(errorLogCounterBucketKey("dropped", Date.parse("2026-01-05T00:07:00.000Z"))).toBe("metrics:reqlog:dropped:202601050007");
		expect(ERROR_LOG_METRICS_KEY_PREFIX).toBe("metrics:reqlog:");
	});

	it("increment: HINCRBY count + EXPIRE (TTL ≥ 24h)，fire-and-forget", () => {
		incrementErrorLogCounter("dropped", Date.parse("2026-12-30T07:58:12.000Z"), redis as never);
		expect(pipeline.hincrby).toHaveBeenCalledWith("metrics:reqlog:dropped:202612300758", "count", 1);
		const expireCall = pipeline.expire.mock.calls[0]?.[1] as number;
		expect(expireCall).toBeGreaterThanOrEqual(86_400);
		expect(pipeline.exec).toHaveBeenCalled();
	});

	it("increment: Redis 未配置 → 静默跳过（不影响请求）", () => {
		pipeline.hincrby.mockClear();
		pipeline.expire.mockClear();
		pipeline.exec.mockClear();
		incrementErrorLogCounter("dropped", Date.now(), null);
		expect(pipeline.hincrby).not.toHaveBeenCalled();
	});

	it("increment: exec 失败静默（不抛错）", () => {
		pipeline.exec.mockRejectedValueOnce(new Error("redis down"));
		expect(() => incrementErrorLogCounter("persistfail", Date.now(), redis as never)).not.toThrow();
	});

	it("readRecentErrorLogCounts: 最近 60 分钟桶求和", async () => {
		pipeline.hgetall.mockClear();
		pipeline.exec.mockResolvedValueOnce([
			[null, { count: 3 }],
			[null, { count: 4 }],
			...Array.from({ length: 58 }, () => [null, {}] as [null, Record<string, never>]),
			[null, { count: 10 }],
			...Array.from({ length: 59 }, () => [null, {}] as [null, Record<string, never>]),
		]);
		const counts = await readRecentErrorLogCounts({ nowMs: Date.parse("2026-12-30T08:00:00.000Z"), redis: redis as never });
		expect(counts).toEqual({ droppedRecent: 7, persistFailedRecent: 10 });
		// 120 个 hgetall（2 类 × 60 分钟）
		expect(pipeline.hgetall).toHaveBeenCalledTimes(120);
	});

	it("readRecentErrorLogCounts: Redis 未配置 → 恒 0（诚实降级，非错误态）", async () => {
		const counts = await readRecentErrorLogCounts({ nowMs: Date.now(), redis: null });
		expect(counts).toEqual({ droppedRecent: 0, persistFailedRecent: 0 });
	});

	it("readRecentErrorLogCounts: Redis 读失败 → 恒 0（不抛错）", async () => {
		pipeline.exec.mockRejectedValueOnce(new Error("redis unreachable"));
		const counts = await readRecentErrorLogCounts({ nowMs: Date.now(), redis: redis as never });
		expect(counts).toEqual({ droppedRecent: 0, persistFailedRecent: 0 });
	});
});

// —— DEF-94-01 回归：Node env 布线层（Tester 报告 §5 建议方案 ①）——
// createNodeWorkerEnv()（node-env.ts）为选定键投影（无 ...process.env 兜底展开），
// 产物不含 REQUEST_LOG_* 三键；调用点此前对象级传 c.env 使 process.env 回退永不
// 触发，三键在 Node 部署形态全部失效。修复后两处调用点（OBS-03 meta / requestTrace
// 落库）共用 readErrorLogPolicyWithNodeFallback 值级回退（与 resolveSlowThresholdMs
// 同法）。本组测试以「createNodeWorkerEnv 产物形态」（非空投影对象、不含三键）注入，
// 断言三键回退生效，防同类缺口再漏测。
describe("readErrorLogPolicyWithNodeFallback（DEF-94-01 回归：Node env 布线层）", () => {
	/** 模拟 createNodeWorkerEnv() 产物形态：非空对象、选定键投影、不含三键 */
	const NODE_WORKER_ENV_SHAPE = {
		DB: {},
		JWT_SECRET: "dev-secret",
		REDIS_URL: "redis://127.0.0.1:6379",
		NODE_ENV: "test",
	};

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("投影产物形态（不含三键）+ process.env 注入 → 三键值级回退全部生效", () => {
		vi.stubEnv("REQUEST_LOG_ERROR_ENABLED", "false");
		vi.stubEnv("REQUEST_LOG_4XX_SAMPLE_RATE", "0");
		vi.stubEnv("REQUEST_LOG_ERROR_RATE_LIMIT_PER_MIN", "5");
		const policy = readErrorLogPolicyWithNodeFallback(NODE_WORKER_ENV_SHAPE);
		expect(policy).toEqual({
			enabled: false,
			sampleRate4xxPercent: 0,
			rateLimitPerMin: 5,
		});
	});

	it("投影产物显式含三键（云形态/未来扩清单）→ c.env 值优先于 process.env", () => {
		vi.stubEnv("REQUEST_LOG_4XX_SAMPLE_RATE", "0");
		const policy = readErrorLogPolicyWithNodeFallback({
			...NODE_WORKER_ENV_SHAPE,
			REQUEST_LOG_4XX_SAMPLE_RATE: "50",
		});
		expect(policy.sampleRate4xxPercent).toBe(50);
	});

	it("两处均未配置 → G1 定稿默认档（enabled=true / 25 / 120）", () => {
		const policy = readErrorLogPolicyWithNodeFallback(NODE_WORKER_ENV_SHAPE);
		expect(policy).toEqual({
			enabled: ERROR_LOG_ENABLED_DEFAULT,
			sampleRate4xxPercent: ERROR_LOG_4XX_SAMPLE_RATE_DEFAULT_PERCENT,
			rateLimitPerMin: ERROR_LOG_RATE_LIMIT_PER_MIN_DEFAULT,
		});
	});

	it("c.env 值为空串 → 视为未配置回退默认（isUnset 语义跨回退层一致）", () => {
		vi.stubEnv("REQUEST_LOG_ERROR_ENABLED", "");
		const policy = readErrorLogPolicyWithNodeFallback({
			...NODE_WORKER_ENV_SHAPE,
			REQUEST_LOG_ERROR_ENABLED: "",
		});
		expect(policy.enabled).toBe(true);
	});

	it("meta 视图联动：注入 sampleRate=0 → EC-94-01 输出 0（采样全关可自证）", () => {
		vi.stubEnv("REQUEST_LOG_4XX_SAMPLE_RATE", "0");
		const policy = readErrorLogPolicyWithNodeFallback(NODE_WORKER_ENV_SHAPE);
		expect(toErrorLogMetaView(policy).sampleRate4xx).toBe(0);
	});

	it("根因固化：readErrorLogPolicy（对象级）在投影形态下不回退 process.env——调用点禁止改回旧函数", () => {
		vi.stubEnv("REQUEST_LOG_ERROR_ENABLED", "false");
		const policy = readErrorLogPolicy(NODE_WORKER_ENV_SHAPE);
		// 原缺陷形态复现：非空 c.env 使对象级回退永不触发 → 恒默认档
		expect(policy.enabled).toBe(true);
	});
});

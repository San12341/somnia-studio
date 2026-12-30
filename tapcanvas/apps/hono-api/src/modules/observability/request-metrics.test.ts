import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	buildMetricsWindowPlan,
	incrementRequestMetrics,
	metricsBucketKey,
	parseMetricsWindow,
	readRequestMetricsSeries,
	readSlowThresholdMs,
	summarizePoints,
	type MetricsRedisLike,
} from "./request-metrics";

type HashStore = Map<string, Record<string, number>>;

function createFakeRedis(store: HashStore): MetricsRedisLike {
	return {
		pipeline() {
			const queue: Array<{ cmd: "hincrby" | "expire" | "hgetall"; args: unknown[] }> = [];
			return {
				hincrby(key: string, field: string, by: number) {
					queue.push({ cmd: "hincrby", args: [key, field, by] });
					return undefined;
				},
				expire(key: string, seconds: number) {
					queue.push({ cmd: "expire", args: [key, seconds] });
					return undefined;
				},
				hgetall(key: string) {
					queue.push({ cmd: "hgetall", args: [key] });
					return undefined;
				},
				async exec() {
					return queue.map(({ cmd, args }) => {
						const [key] = args as [string, ...unknown[]];
						if (cmd === "hincrby") {
							const [, field, by] = args as [string, string, number];
							const current = store.get(key) ?? {};
							const next = { ...current, [field]: (current[field] ?? 0) + by };
							store.set(key, next);
							return [null, next[field]] as [null, number];
						}
						if (cmd === "expire") {
							const [, seconds] = args as [string, number];
							store.set(`ttl:${key}`, { ttl: seconds });
							return [null, 1] as [null, number];
						}
						const hash = store.get(key);
						return [null, hash ? { ...hash } : {}] as [null, Record<string, number>];
					});
				},
			};
		},
	};
}

async function flushAsync(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("metrics bucket key", () => {
	it("maps epoch ms to UTC minute bucket key (BR-7)", () => {
		expect(metricsBucketKey(Date.parse("2026-12-29T08:05:00.000Z"))).toBe("metrics:req:202612290805");
		expect(metricsBucketKey(Date.parse("2026-01-01T00:00:00.000Z"))).toBe("metrics:req:202601010000");
	});
});

describe("slow threshold", () => {
	it("parses positive values and clamps/falls back like the middleware", () => {
		expect(readSlowThresholdMs("1500")).toBe(1500);
		expect(readSlowThresholdMs(250)).toBe(250);
		expect(readSlowThresholdMs("0")).toBe(30_000);
		expect(readSlowThresholdMs("-5")).toBe(30_000);
		expect(readSlowThresholdMs("abc")).toBe(30_000);
		expect(readSlowThresholdMs(undefined)).toBe(30_000);
	});
});

describe("window plan", () => {
	it("returns fixed 60/1440 minute buckets ending at the current minute", () => {
		const now = Date.parse("2026-12-29T08:00:30.000Z");
		const oneHour = buildMetricsWindowPlan("1h", now);
		expect(oneHour.granularity).toBe("minute");
		expect(oneHour.buckets).toHaveLength(60);
		expect(oneHour.buckets[0]!.pointMs).toBe(Date.parse("2026-12-29T07:01:00.000Z"));
		expect(oneHour.buckets.at(-1)!.pointMs).toBe(Date.parse("2026-12-29T08:00:00.000Z"));

		const oneDay = buildMetricsWindowPlan("24h", now);
		expect(oneDay.buckets).toHaveLength(1440);
		expect(oneDay.buckets[0]!.pointMs).toBe(Date.parse("2026-12-28T08:01:00.000Z"));
	});

	it("returns exactly 168 hour points for 7d, each summing 60 minute buckets", () => {
		const now = Date.parse("2026-12-29T08:12:45.000Z");
		const plan = buildMetricsWindowPlan("7d", now);
		expect(plan.granularity).toBe("hour");
		expect(plan.buckets).toHaveLength(168);
		// 168 点覆盖 [lastHour-167h .. lastHour]（末点=当前小时，首点间隔恒 167h）
		expect(plan.buckets[0]!.pointMs).toBe(Date.parse("2026-12-22T09:00:00.000Z"));
		expect(plan.buckets.at(-1)!.pointMs).toBe(Date.parse("2026-12-29T08:00:00.000Z"));
		for (const bucket of plan.buckets) {
			expect(bucket.keyMsList).toHaveLength(60);
		}
	});

	it("maps today to local midnight with at most 1440 minute points", () => {
		const now = Date.parse("2026-12-29T08:12:45.000Z");
		const plan = buildMetricsWindowPlan("today", now);
		expect(plan.granularity).toBe("minute");
		expect(plan.buckets.length).toBeLessThanOrEqual(1440);
		const midnight = new Date(plan.fromMs);
		expect(midnight.getHours()).toBe(0);
		expect(midnight.getMinutes()).toBe(0);
	});

	it("rejects invalid window values", () => {
		expect(parseMetricsWindow(undefined)).toBe("24h");
		expect(parseMetricsWindow("")).toBe("24h");
		expect(parseMetricsWindow("1h")).toBe("1h");
		expect(parseMetricsWindow("7d")).toBe("7d");
		expect(parseMetricsWindow("30m")).toBeNull();
	});
});

describe("incrementRequestMetrics", () => {
	let store: HashStore;
	let redis: MetricsRedisLike;

	beforeEach(() => {
		store = new Map();
		redis = createFakeRedis(store);
	});

	it("writes a single bucket with total/error/abort/slow fields and TTL", async () => {
		const startedAtMs = Date.parse("2026-12-29T08:05:12.000Z");
		incrementRequestMetrics(
			{ startedAtMs, status: 502, aborted: true, isSlow: true },
			redis,
		);
		await flushAsync();

		const key = "metrics:req:202612290805";
		expect(store.get(key)).toEqual({ total: 1, error: 1, abort: 1, slow: 1 });
		expect(store.get(`ttl:${key}`)).toEqual({ ttl: 604_800 });
	});

	it("counts only total for normal successful requests", async () => {
		incrementRequestMetrics(
			{ startedAtMs: Date.parse("2026-12-29T08:05:00.000Z"), status: 200, aborted: false, isSlow: false },
			redis,
		);
		await flushAsync();
		expect(store.get("metrics:req:202612290805")).toEqual({ total: 1 });
	});

	it("accumulates within the same bucket and does not split across minutes", async () => {
		incrementRequestMetrics(
			{ startedAtMs: Date.parse("2026-12-29T08:05:10.000Z"), status: 200, aborted: false, isSlow: false },
			redis,
		);
		incrementRequestMetrics(
			{ startedAtMs: Date.parse("2026-12-29T08:05:50.000Z"), status: 404, aborted: false, isSlow: true },
			redis,
		);
		await flushAsync();
		// 桶按开始分钟归属：同分钟两次请求都在同一桶；404 非 5xx 不计 error
		expect(store.get("metrics:req:202612290805")).toEqual({ total: 2, slow: 1 });
	});

	it("skips entirely when redis is unavailable (R1)", async () => {
		expect(() =>
			incrementRequestMetrics(
				{ startedAtMs: Date.parse("2026-12-29T08:05:00.000Z"), status: 200, aborted: false, isSlow: false },
				null,
			),
		).not.toThrow();
		expect(store.size).toBe(0);
	});
});

describe("summarizePoints (Q-2)", () => {
	it("computes (error+abort)/total rounded to 4 decimals", () => {
		const summary = summarizePoints([
			{ t: "2026-12-29T08:00:00.000Z", total: 3000, error: 1, abort: 0, slow: 0 },
			{ t: "2026-12-29T08:01:00.000Z", total: 0, error: 0, abort: 0, slow: 0 },
		]);
		expect(summary.total).toBe(3000);
		expect(summary.errorRate).toBe(0.0003);
	});

	it("returns 0 for empty totals", () => {
		expect(summarizePoints([{ t: "2026-12-29T08:00:00.000Z", total: 0, error: 0, abort: 0, slow: 0 }])).toEqual({
			total: 0,
			error: 0,
			abort: 0,
			slow: 0,
			errorRate: 0,
		});
	});
});

describe("readRequestMetricsSeries", () => {
	beforeEach(() => {
		vi.unstubAllEnvs();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("returns unconfigured empty series when REDIS_URL is unset and no client injected", async () => {
		vi.stubEnv("REDIS_URL", "");
		const series = await readRequestMetricsSeries({ window: "24h", slowThresholdMs: 30_000 });
		expect(series.dataSource).toBe("unconfigured");
		expect(series.points).toEqual([]);
		expect(series.summary.total).toBe(0);
	});

	it("reads buckets and aggregates into minute points", async () => {
		vi.stubEnv("REDIS_URL", "");
		const store: HashStore = new Map();
		store.set("metrics:req:202612290759", { total: 12, error: 0, abort: 1, slow: 2 });
		store.set("metrics:req:202612290800", { total: 3, error: 1, abort: 0, slow: 0 });
		const redis = createFakeRedis(store);
		const nowMs = Date.parse("2026-12-29T08:00:30.000Z");
		const series = await readRequestMetricsSeries(
			{ window: "1h", nowMs, slowThresholdMs: 30_000 },
			redis,
		);
		expect(series.dataSource).toBe("redis");
		expect(series.window).toBe("1h");
		expect(series.granularity).toBe("minute");
		expect(series.points).toHaveLength(60);
		expect(series.points.at(-1)).toEqual({ t: "2026-12-29T08:00:00.000Z", total: 3, error: 1, abort: 0, slow: 0 });
		expect(series.points.at(-2)).toEqual({ t: "2026-12-29T07:59:00.000Z", total: 12, error: 0, abort: 1, slow: 2 });
		// 缺桶按 0 计
		expect(series.points[0]).toEqual({ t: "2026-12-29T07:01:00.000Z", total: 0, error: 0, abort: 0, slow: 0 });
		expect(series.summary).toEqual({ total: 15, error: 1, abort: 1, slow: 2, errorRate: Number(((1 + 1) / 15).toFixed(4)) });
		expect(series.slowThresholdMs).toBe(30_000);
	});

	it("downsamples 7d window into 168 hour points", async () => {
		vi.stubEnv("REDIS_URL", "");
		const store: HashStore = new Map();
		// 07:59 与 08:00 两分钟桶跨小时边界，不并桶
		store.set("metrics:req:202612290759", { total: 5 });
		store.set("metrics:req:202612290800", { total: 7 });
		const redis = createFakeRedis(store);
		const nowMs = Date.parse("2026-12-29T08:00:30.000Z");
		const series = await readRequestMetricsSeries(
			{ window: "7d", nowMs, slowThresholdMs: 30_000 },
			redis,
		);
		expect(series.granularity).toBe("hour");
		expect(series.points).toHaveLength(168);
		expect(series.points.at(-1)).toEqual({ t: "2026-12-29T08:00:00.000Z", total: 7, error: 0, abort: 0, slow: 0 });
		expect(series.points.at(-2)).toEqual({ t: "2026-12-29T07:00:00.000Z", total: 5, error: 0, abort: 0, slow: 0 });
		expect(series.summary.total).toBe(12);
	});

	it("fills missing buckets with zeros when the redis client is unreachable (R1)", async () => {
		vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6379");
		const redis: MetricsRedisLike = {
			pipeline: () => {
				throw new Error("connection refused");
			},
		} as unknown as MetricsRedisLike;
		const series = await readRequestMetricsSeries({ window: "1h", slowThresholdMs: 30_000 }, redis);
		expect(series.dataSource).toBe("redis");
		expect(series.points).toHaveLength(60);
		expect(series.points.every((p) => p.total === 0)).toBe(true);
	});

	it("returns zero-filled points (not empty) when REDIS_URL is set but client is unavailable", async () => {
		vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6379");
		const series = await readRequestMetricsSeries({ window: "1h", slowThresholdMs: 30_000 }, null);
		expect(series.dataSource).toBe("redis");
		expect(series.points).toHaveLength(60);
		expect(series.points.every((p) => p.total === 0)).toBe(true);
		expect(series.summary.total).toBe(0);
	});
});

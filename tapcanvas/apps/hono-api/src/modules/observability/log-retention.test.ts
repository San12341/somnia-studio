import { beforeEach, describe, expect, it, vi } from "vitest";

const requestFindMany = vi.fn();
const requestDeleteMany = vi.fn();
const vendorFindMany = vi.fn();
const vendorDeleteMany = vi.fn();

vi.mock("../../platform/node/prisma", () => ({
	getPrismaClient: () => ({
		api_request_logs: { findMany: requestFindMany, deleteMany: requestDeleteMany },
		vendor_api_call_logs: { findMany: vendorFindMany, deleteMany: vendorDeleteMany },
	}),
}));

import {
	readLogRetentionDays,
	startLogRetentionScheduler,
	sweepExpiredLogs,
} from "./log-retention";

const NOW = new Date("2026-12-30T08:00:00.000Z");

beforeEach(() => {
	vi.clearAllMocks();
	requestFindMany.mockResolvedValue([]);
	requestDeleteMany.mockResolvedValue({ count: 0 });
	vendorFindMany.mockResolvedValue([]);
	vendorDeleteMany.mockResolvedValue({ count: 0 });
});

describe("readLogRetentionDays", () => {
	it("clamps 0 and negatives to 1 (REQUEST_LOG_RETENTION_DAYS=0 钳制 ≥1)", () => {
		expect(readLogRetentionDays("0", 30)).toBe(1);
		expect(readLogRetentionDays(-5, 30)).toBe(1);
	});

	it("parses positive integers and falls back on garbage", () => {
		expect(readLogRetentionDays("7", 30)).toBe(7);
		expect(readLogRetentionDays(14, 30)).toBe(14);
		expect(readLogRetentionDays("abc", 30)).toBe(30);
		expect(readLogRetentionDays(undefined, 30)).toBe(30);
	});
});

describe("sweepExpiredLogs", () => {
	it("sweeps api_request_logs by started_at cutoff in batches with re-check", async () => {
		requestFindMany
			.mockResolvedValueOnce([{ id: "r1" }, { id: "r2" }])
			.mockResolvedValueOnce([]);
		requestDeleteMany.mockResolvedValue({ count: 2 });
		vendorFindMany.mockResolvedValue([]);

		const result = await sweepExpiredLogs({
			now: NOW,
			batchSize: 2,
			pauseBetweenBatchesMs: 0,
			requestRetentionDays: 30,
			vendorRetentionDays: 90,
		});

		const expectedCutoff = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
		expect(requestFindMany).toHaveBeenCalledWith({
			select: { id: true },
			where: { started_at: { lt: expectedCutoff } },
			orderBy: { started_at: "asc" },
			take: 2,
		});
		expect(requestDeleteMany).toHaveBeenCalledWith({
			where: { id: { in: ["r1", "r2"] }, started_at: { lt: expectedCutoff } },
		});
		expect(result.requestLogs).toEqual({ cutoffIso: expectedCutoff, deleted: 2, batches: 1 });
		expect(result.vendorCallLogs.deleted).toBe(0);
	});

	it("sweeps vendor_api_call_logs by finished_at with composite-key OR deletes (Q-3)", async () => {
		requestFindMany.mockResolvedValue([]);
		vendorFindMany
			.mockResolvedValueOnce([
				{ user_id: "u1", vendor: "muse", task_id: "t1" },
				{ user_id: "u2", vendor: "sora", task_id: "t2" },
			])
			.mockResolvedValueOnce([]);
		vendorDeleteMany.mockResolvedValue({ count: 2 });

		const result = await sweepExpiredLogs({
			now: NOW,
			batchSize: 2,
			pauseBetweenBatchesMs: 0,
			requestRetentionDays: 30,
			vendorRetentionDays: 90,
		});

		const expectedCutoff = new Date(NOW.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();
		expect(vendorFindMany).toHaveBeenCalledWith({
			select: { user_id: true, vendor: true, task_id: true },
			where: { finished_at: { lt: expectedCutoff } },
			orderBy: { finished_at: "asc" },
			take: 2,
		});
		expect(vendorDeleteMany).toHaveBeenCalledWith({
			where: {
				OR: [
					{ user_id: "u1", vendor: "muse", task_id: "t1", finished_at: { lt: expectedCutoff } },
					{ user_id: "u2", vendor: "sora", task_id: "t2", finished_at: { lt: expectedCutoff } },
				],
			},
		});
		expect(result.vendorCallLogs).toEqual({ cutoffIso: expectedCutoff, deleted: 2, batches: 1 });
	});

	it("reads retention days from env with clamping to >= 1", async () => {
		vi.stubEnv("REQUEST_LOG_RETENTION_DAYS", "0");
		vi.stubEnv("VENDOR_LOG_RETENTION_DAYS", "7");
		try {
			requestFindMany.mockResolvedValue([]);
			vendorFindMany.mockResolvedValue([]);
			const result = await sweepExpiredLogs({ now: NOW, pauseBetweenBatchesMs: 0 });
			const requestCutoff = new Date(NOW.getTime() - 1 * 24 * 60 * 60 * 1000).toISOString();
			const vendorCutoff = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
			expect(result.requestLogs.cutoffIso).toBe(requestCutoff);
			expect(result.vendorCallLogs.cutoffIso).toBe(vendorCutoff);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("stops immediately with zero deletes when tables are empty", async () => {
		const result = await sweepExpiredLogs({
			now: NOW,
			pauseBetweenBatchesMs: 0,
			requestRetentionDays: 30,
			vendorRetentionDays: 90,
		});
		expect(requestDeleteMany).not.toHaveBeenCalled();
		expect(vendorDeleteMany).not.toHaveBeenCalled();
		expect(result.requestLogs.deleted).toBe(0);
		expect(result.requestLogs.batches).toBe(0);
		expect(result.vendorCallLogs.deleted).toBe(0);
	});
});

describe("startLogRetentionScheduler", () => {
	it("runs once after startup and then once per day, and stops cleanly", async () => {
		vi.useFakeTimers();
		vi.stubEnv("NODE_ENV", "development");
		const stop = startLogRetentionScheduler();
		try {
			await vi.advanceTimersByTimeAsync(60 * 1000);
			expect(requestFindMany).toHaveBeenCalledTimes(1);
			expect(vendorFindMany).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
			expect(requestFindMany).toHaveBeenCalledTimes(2);

			stop();
			await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
			expect(requestFindMany).toHaveBeenCalledTimes(2);
		} finally {
			stop();
			vi.unstubAllEnvs();
			vi.useRealTimers();
		}
	});

	it("is a no-op under NODE_ENV=test", () => {
		vi.stubEnv("NODE_ENV", "test");
		try {
			const stop = startLogRetentionScheduler();
			expect(typeof stop).toBe("function");
			stop();
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

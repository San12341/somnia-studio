import { beforeEach, describe, expect, it, vi } from "vitest";

const queryRaw = vi.fn();

vi.mock("../../platform/node/prisma", () => ({
	getPrismaClient: () => ({
		$queryRaw: queryRaw,
	}),
}));

vi.mock("../task/vendor-call-logs.repo", () => ({
	normalizeVendorCallLogKey: (vendor: string) => {
		const normalized = (vendor || "").trim().toLowerCase();
		return normalized === "muse" || normalized.startsWith("muse:") ? "muse" : normalized;
	},
}));

import {
	TASKS_BY_REQUEST_MAX,
	listTasksByRequestId,
	resolveRequestIdByMuseTaskId,
	resolveRequestIdByVendorTaskId,
} from "./task-mapping.repo";

beforeEach(() => {
	vi.clearAllMocks();
});

describe("OBS-05 listTasksByRequestId（EC-94-02/03）", () => {
	it("未命中 → 空数组（恒 200 诚实态，无 404）", async () => {
		queryRaw.mockResolvedValueOnce([]);
		const tasks = await listTasksByRequestId("no-mapping-request-id");
		expect(tasks).toEqual([]);
	});

	it("命中 → 字段完整映射（vendor 归一化、startedAt 可 null）", async () => {
		queryRaw.mockResolvedValueOnce([
			{
				task_id: "row_123",
				vendor: "muse",
				task_kind: "image",
				status: "failed",
				started_at: "2026-12-30T07:58:13.000Z",
			},
			{
				task_id: "row_124",
				vendor: "muse:battle",
				task_kind: null,
				status: "running",
				started_at: null,
			},
		]);
		const tasks = await listTasksByRequestId("9f2e1d7c");
		expect(tasks).toEqual([
			{
				taskId: "row_123",
				vendor: "muse",
				taskKind: "image",
				status: "failed",
				startedAt: "2026-12-30T07:58:13.000Z",
			},
			{
				taskId: "row_124",
				vendor: "muse",
				taskKind: null,
				status: "running",
				startedAt: null,
			},
		]);
	});

	it("SQL 按索引等值查询 + started_at DESC NULLS LAST（null 视为最早）+ 防御上限 20", async () => {
		queryRaw.mockResolvedValueOnce([]);
		await listTasksByRequestId("req-1");
		const sql = queryRaw.mock.calls[0]?.[0] as { strings?: readonly string[]; values?: unknown[] };
		const sqlText = (sql.strings ?? []).join(" ");
		expect(sqlText).toContain("WHERE request_id =");
		expect(sqlText).toContain("ORDER BY started_at DESC NULLS LAST");
		expect(sqlText).toContain("LIMIT");
		// 查询参数：归一后的 requestId + 防御上限 20（EC-94-03）
		expect(sql.values ?? []).toContain("req-1");
		expect(sql.values ?? []).toContain(20);
		expect(TASKS_BY_REQUEST_MAX).toBe(20);
	});

	it("空白 requestId → 防御性空数组（不发起查询）", async () => {
		const tasks = await listTasksByRequestId("   ");
		expect(tasks).toEqual([]);
		expect(queryRaw).not.toHaveBeenCalled();
	});
});

describe("OBS-06 source=vendor resolveRequestIdByVendorTaskId（EC-94-05）", () => {
	it("命中行 request_id 有值 → 返回该值", async () => {
		queryRaw.mockResolvedValueOnce([{ request_id: "req-abc" }]);
		expect(await resolveRequestIdByVendorTaskId("row_123")).toBe("req-abc");
	});

	it("命中行 request_id NULL → 诚实返回 null（历史无映射态，不做跨行兜底）", async () => {
		queryRaw.mockResolvedValueOnce([{ request_id: null }]);
		expect(await resolveRequestIdByVendorTaskId("row_legacy")).toBeNull();
	});

	it("无命中行 → null（vendor 域不做 not_mapped 判定）", async () => {
		queryRaw.mockResolvedValueOnce([]);
		expect(await resolveRequestIdByVendorTaskId("ghost-task")).toBeNull();
	});

	it("多行命中 → SQL 取 started_at 最新一行（DESC NULLS LAST LIMIT 1）", async () => {
		queryRaw.mockResolvedValueOnce([{ request_id: "latest" }]);
		await resolveRequestIdByVendorTaskId("multi-row-task");
		const sqlText = ((queryRaw.mock.calls[0]?.[0] as { strings?: readonly string[] }).strings ?? []).join(" ");
		expect(sqlText).toContain("WHERE task_id =");
		expect(sqlText).toContain("ORDER BY started_at DESC NULLS LAST");
		expect(sqlText).toContain("LIMIT 1");
	});
});

describe("OBS-06 source=muse resolveRequestIdByMuseTaskId（EC-94-04 三态）", () => {
	it("pid 无记录 → { mapped: false }（路由层返回 not_mapped 形态三）", async () => {
		queryRaw.mockResolvedValueOnce([]);
		expect(await resolveRequestIdByMuseTaskId("task_unknown")).toEqual({
			mapped: false,
			requestId: null,
		});
		expect(queryRaw).toHaveBeenCalledTimes(1);
	});

	it("pid 有记录且 vendor 行 request_id 有值 → { mapped: true, requestId }（形态一）", async () => {
		queryRaw
			.mockResolvedValueOnce([{ task_id: "row_123" }])
			.mockResolvedValueOnce([{ request_id: "req-abc" }]);
		expect(await resolveRequestIdByMuseTaskId("task_muse_1")).toEqual({
			mapped: true,
			requestId: "req-abc",
		});
	});

	it("pid 有记录但 vendor 行 request_id NULL → { mapped: true, requestId: null }（形态二，无 reason）", async () => {
		queryRaw
			.mockResolvedValueOnce([{ task_id: "row_legacy" }])
			.mockResolvedValueOnce([{ request_id: null }]);
		expect(await resolveRequestIdByMuseTaskId("task_muse_2")).toEqual({
			mapped: true,
			requestId: null,
		});
	});

	it("pid 有记录但 task_id 无 vendor 行 → { mapped: true, requestId: null }（诚实 null，非 not_mapped）", async () => {
		queryRaw
			.mockResolvedValueOnce([{ task_id: "row_no_vendor_row" }])
			.mockResolvedValueOnce([]);
		expect(await resolveRequestIdByMuseTaskId("task_muse_3")).toEqual({
			mapped: true,
			requestId: null,
		});
	});

	it("muse 反查 SQL：pid 等值 + updated_at DESC LIMIT 1", async () => {
		queryRaw.mockResolvedValueOnce([]);
		await resolveRequestIdByMuseTaskId("task_muse_4");
		const sqlText = ((queryRaw.mock.calls[0]?.[0] as { strings?: readonly string[] }).strings ?? []).join(" ");
		expect(sqlText).toContain("FROM vendor_task_refs");
		expect(sqlText).toContain("WHERE pid =");
		expect(sqlText).toContain("ORDER BY updated_at DESC");
		expect(sqlText).toContain("LIMIT 1");
	});
});

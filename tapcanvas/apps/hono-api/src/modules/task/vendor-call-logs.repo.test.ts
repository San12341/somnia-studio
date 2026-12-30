import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = {
	vendor_api_call_logs: {
		count: vi.fn(),
		findMany: vi.fn(),
		findUnique: vi.fn(),
		upsert: vi.fn(),
	},
	$queryRaw: vi.fn(),
};

vi.mock("../../platform/node/prisma", () => ({
	getPrismaClient: () => prisma,
}));

import {
	listVendorCallLogs,
	listVendorCallLogsPage,
	normalizeVendorCallLogKey,
	stringifyLogJson,
	upsertVendorCallLogFinal,
	upsertVendorCallLogPayloads,
	upsertVendorCallLogStarted,
} from "./vendor-call-logs.repo";

describe("vendor-call-logs sanitize", () => {
	it("preserves previewDataUrl for inline image base64 payloads", () => {
		const rawBase64 = "QUJD".repeat(64);
		const json = stringifyLogJson({
			jsonBody: {
				contents: [
					{
						parts: [
							{
								inlineData: {
									mimeType: "image/png",
									data: rawBase64,
								},
							},
						],
					},
				],
			},
		});

		expect(json).toBeTruthy();
		const parsed = JSON.parse(String(json)) as {
			jsonBody?: {
				contents?: Array<{
					parts?: Array<{
						inlineData?: {
							mimeType?: string;
							data?: string;
							previewDataUrl?: string;
						};
					}>;
				}>;
			};
		};
		const inlineData =
			parsed.jsonBody?.contents?.[0]?.parts?.[0]?.inlineData ?? null;

		expect(inlineData?.mimeType).toBe("image/png");
		expect(inlineData?.data).toBe(`[inline-image-base64 len=${rawBase64.length}]`);
		expect(inlineData?.previewDataUrl).toBe(
			`data:image/png;base64,${rawBase64}`,
		);
	});
});

describe("listVendorCallLogs taskId filter", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		prisma.vendor_api_call_logs.findMany.mockResolvedValue([]);
	});

	it("includes task_id in where clause when taskId is provided", async () => {
		await listVendorCallLogs({} as never, { userId: "u1", taskId: "t-A" });
		expect(prisma.vendor_api_call_logs.findMany).toHaveBeenCalledTimes(1);
		const args = prisma.vendor_api_call_logs.findMany.mock.calls[0]?.[0] as {
			where?: Record<string, unknown>;
		};
		expect(args?.where).toMatchObject({ user_id: "u1", task_id: "t-A" });
	});

	it("trims taskId and ignores empty/whitespace values", async () => {
		await listVendorCallLogs({} as never, { userId: "u1", taskId: "  " });
		const args = prisma.vendor_api_call_logs.findMany.mock.calls[0]?.[0] as {
			where?: Record<string, unknown>;
		};
		expect(args?.where).not.toHaveProperty("task_id");
	});

	it("omits task_id from where clause when taskId is not provided", async () => {
		await listVendorCallLogs({} as never, { userId: "u1" });
		const args = prisma.vendor_api_call_logs.findMany.mock.calls[0]?.[0] as {
			where?: Record<string, unknown>;
		};
		expect(args?.where).not.toHaveProperty("task_id");
	});
});

describe("listVendorCallLogsPage", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		prisma.$queryRaw
			.mockResolvedValueOnce([{ total: 1n }])
			.mockResolvedValueOnce([{
				row_id: 0,
				user_id: "user-1",
				user_login: "phone_1273",
				user_name: null,
				vendor: "muse",
				task_id: "task-9",
				task_kind: "image_to_video",
				status: "succeeded",
				started_at: "2026-07-01T00:00:00.000Z",
				finished_at: "2026-07-01T00:01:00.000Z",
				duration_ms: 60_000,
				error_message: null,
				request_json: null,
				response_json: null,
				created_at: "2026-07-01T00:00:00.000Z",
				updated_at: "2026-07-01T00:01:00.000Z",
			}]);
	});

	it("returns the canonical task projection and its projected count", async () => {
		const result = await listVendorCallLogsPage({} as never, {
			page: 3,
			pageSize: 20,
			userId: " user-1 ",
			vendor: " MUSE ",
			status: "failed",
			taskKind: "text_to_video",
			taskId: "task-9",
			createdFrom: "2026-07-01T00:00:00.000Z",
			createdTo: "2026-07-22T00:00:00.000Z",
		});

		expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
		const projectedQuery = prisma.$queryRaw.mock.calls[1]?.[0] as { strings?: readonly string[] };
		expect(projectedQuery.strings?.join(" ")).toContain("double precision");
		expect(result.total).toBe(1);
		expect(result.rows).toEqual([
			expect.objectContaining({
				vendor: "muse",
				task_id: "task-9",
				task_kind: "image_to_video",
				status: "succeeded",
			}),
		]);
	});
});

describe("canonical vendor-call identity", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		prisma.vendor_api_call_logs.findUnique.mockResolvedValue({
			started_at: "2026-08-12T14:52:40.000Z",
		});
		prisma.vendor_api_call_logs.upsert.mockResolvedValue(undefined);
	});

	it("collapses all pool vendor aliases to one supplier identity", () => {
		expect(normalizeVendorCallLogKey(" MUSE:muse ")).toBe("muse");
		expect(normalizeVendorCallLogKey("muse:ark")).toBe("muse");
		expect(normalizeVendorCallLogKey("fal")).toBe("fal");
	});

	it("infers terminal duration from the canonical started row", async () => {
		await upsertVendorCallLogFinal({} as never, {
			userId: "user-1",
			vendor: "muse:muse",
			taskId: "task-1",
			taskKind: "image_to_video",
			status: "succeeded",
			nowIso: "2026-08-12T14:53:40.000Z",
		});

		expect(prisma.vendor_api_call_logs.findUnique).toHaveBeenCalledWith({
			where: {
				user_id_vendor_task_id: {
					user_id: "user-1",
					vendor: "muse",
					task_id: "task-1",
				},
			},
		});
		expect(prisma.vendor_api_call_logs.upsert).toHaveBeenCalledWith(
			expect.objectContaining({
				update: expect.objectContaining({ duration_ms: 60_000 }),
			}),
		);
	});
});

// —— EXP-94 改进点 2：两段式写入规约（api-contract §4 #2，BR-94-6）——
// request_id 仅出现在 upsert create 分支；update 分支一律不含该列。

describe("vendor-call-logs request_id 两段式写入", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		prisma.vendor_api_call_logs.findUnique.mockResolvedValue(null);
		prisma.vendor_api_call_logs.upsert.mockResolvedValue(undefined);
	});

	it("create 分支写入传入的 requestId（started）", async () => {
		await upsertVendorCallLogStarted({} as never, {
			userId: "user-1",
			vendor: "muse",
			taskId: "task-1",
			requestId: "req-create-1",
			nowIso: "2026-12-30T08:00:00.000Z",
		});
		const create = prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.create;
		expect(create.request_id).toBe("req-create-1");
		const update = prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.update;
		expect(update).not.toHaveProperty("request_id");
	});

	it("create 分支未传 requestId → 写 NULL（worker/合成 context 行）", async () => {
		await upsertVendorCallLogStarted({} as never, {
			userId: "user-1",
			vendor: "muse",
			taskId: "task-2",
			nowIso: "2026-12-30T08:00:00.000Z",
		});
		const create = prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.create;
		expect(create.request_id).toBeNull();
	});

	it("final create 分支写入 requestId；update 分支不含该列（重试/重复回调不覆盖）", async () => {
		// 首次：行不存在 → create
		await upsertVendorCallLogFinal({} as never, {
			userId: "user-1",
			vendor: "muse",
			taskId: "task-3",
			status: "failed",
			errorMessage: "upstream 502",
			requestId: "req-final-1",
			nowIso: "2026-12-30T08:01:00.000Z",
		});
		expect(prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.create.request_id).toBe("req-final-1");
		expect(prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("request_id");

		// 重试/重复回调：行已存在 → update 分支（request_id 列不在 update 数据中 → DB 原值保留）
		vi.clearAllMocks();
		prisma.vendor_api_call_logs.findUnique.mockResolvedValue({
			task_kind: "image",
			status: "failed",
			started_at: "2026-12-30T08:00:00.000Z",
			request_id: "req-final-1",
		});
		prisma.vendor_api_call_logs.upsert.mockResolvedValue(undefined);
		await upsertVendorCallLogFinal({} as never, {
			userId: "user-1",
			vendor: "muse",
			taskId: "task-3",
			status: "failed",
			errorMessage: "upstream 502 retry",
			requestId: "req-final-1",
			nowIso: "2026-12-30T08:02:00.000Z",
		});
		expect(prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("request_id");
	});

	it("payloads create 分支写入 requestId；update 分支不含该列", async () => {
		await upsertVendorCallLogPayloads({} as never, {
			userId: "user-1",
			vendor: "muse",
			taskId: "task-4",
			request: { a: 1 },
			upstreamResponse: { b: 2 },
			requestId: "req-payloads-1",
			nowIso: "2026-12-30T08:03:00.000Z",
		});
		expect(prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.create.request_id).toBe("req-payloads-1");
		expect(prisma.vendor_api_call_logs.upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("request_id");
	});

	it("listVendorCallLogsPage 投影携带 request_id（ranked.request_id 进 projected）", async () => {
		prisma.$queryRaw
			.mockResolvedValueOnce([{ total: 0n }])
			.mockResolvedValueOnce([]);
		await listVendorCallLogsPage({} as never, { page: 1, pageSize: 20 });
		const projectedQuery = prisma.$queryRaw.mock.calls[1]?.[0] as { strings?: readonly string[] };
		expect(projectedQuery.strings?.join(" ")).toContain("ranked.request_id");
	});
});

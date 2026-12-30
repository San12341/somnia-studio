import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext, WorkerEnv } from "../../types";
import { TaskResultSchema } from "./task.schemas";

const mocks = vi.hoisted(() => ({
	releaseTeamCreditsOnFailure: vi.fn(),
	resolveTeamCreditsCostForTask: vi.fn(),
	settleTeamCreditsOnSuccess: vi.fn(),
	upsertVendorCallLogFinal: vi.fn(),
	upsertVendorCallLogPayloads: vi.fn(),
	upsertVendorCallLogStarted: vi.fn(),
}));

vi.mock("../billing/billing.service", () => ({
	resolveTeamCreditsCostForTask: mocks.resolveTeamCreditsCostForTask,
}));
vi.mock("../team/team.service", () => ({
	releaseTeamCreditsOnFailure: mocks.releaseTeamCreditsOnFailure,
	settleTeamCreditsOnSuccess: mocks.settleTeamCreditsOnSuccess,
}));
vi.mock("./vendor-call-logs.repo", () => ({
	upsertVendorCallLogFinal: mocks.upsertVendorCallLogFinal,
	upsertVendorCallLogPayloads: mocks.upsertVendorCallLogPayloads,
	upsertVendorCallLogStarted: mocks.upsertVendorCallLogStarted,
}));

import {
	recordVendorCallFromTaskResult,
	recordVendorCallLogFromTaskResult,
	recordVendorCallPayloads,
	resolveTaskTriggerRequestId,
} from "./task.vendor-call-utils";

const env = { DB: {}, JWT_SECRET: "test-secret" } as unknown as WorkerEnv;
/** 共享 fixture：带变量存储的上下文（EXP-94 起 recordVendorCall* 读取上下文变量） */
function buildStoredContext(vars: Record<string, unknown> = {}): AppContext {
	const store = new Map<string, unknown>(Object.entries(vars));
	return {
		env,
		get: (key: string) => store.get(key),
		set: (key: string, value: unknown) => store.set(key, value),
	} as unknown as AppContext;
}
const context = buildStoredContext();

describe("task vendor-call billing identity", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.releaseTeamCreditsOnFailure.mockResolvedValue(undefined);
		mocks.resolveTeamCreditsCostForTask.mockResolvedValue(171);
		mocks.settleTeamCreditsOnSuccess.mockResolvedValue(undefined);
		mocks.upsertVendorCallLogFinal.mockResolvedValue(undefined);
	});

	it("releases a failed task without repricing or replacing its primary error", async () => {
		const result = TaskResultSchema.parse({
			id: "failed-video-task",
			kind: "text_to_video",
			status: "failed",
			assets: [],
			raw: {
				error: "模型规格积分价格未配置",
				details: {
					modelKey: "doubao-seedance-2-0-260128",
					specKey: "video:720p:10s",
				},
			},
		});

		await expect(recordVendorCallFromTaskResult(context, {
			userId: "user-1",
			vendor: "muse:ark",
			taskKind: "text_to_video",
			result,
		})).resolves.toBeUndefined();

		expect(mocks.resolveTeamCreditsCostForTask).not.toHaveBeenCalled();
		expect(mocks.releaseTeamCreditsOnFailure).toHaveBeenCalledWith(
			context,
			"user-1",
			expect.objectContaining({
				taskId: "failed-video-task",
				modelKey: "doubao-seedance-2-0-260128",
				specKey: "video:720p:10s",
			}),
		);
		expect(mocks.upsertVendorCallLogFinal).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ errorMessage: "模型规格积分价格未配置" }),
		);
	});

	it("uses call-site model and spec when a successful upstream result omits them", async () => {
		const result = TaskResultSchema.parse({
			id: "success-video-task",
			kind: "text_to_video",
			status: "succeeded",
			assets: [{ type: "video", url: "https://assets.example/video.mp4" }],
			raw: { response: { status: "succeeded" } },
		});

		await recordVendorCallFromTaskResult(context, {
			userId: "user-1",
			vendor: "muse:ark",
			taskKind: "text_to_video",
			modelKey: "doubao-seedance-2-0-260128",
			specKey: "video:720p:10s",
			result,
		});

		expect(mocks.resolveTeamCreditsCostForTask).toHaveBeenCalledWith(context, {
			taskKind: "text_to_video",
			modelKey: "doubao-seedance-2-0-260128",
			specKey: "video:720p:10s",
		});
		expect(mocks.settleTeamCreditsOnSuccess).toHaveBeenCalledWith(
			context,
			"user-1",
			expect.objectContaining({ amount: 171 }),
		);
	});

	it("records one supplier terminal row for a pool vendor identity", async () => {
		const result = TaskResultSchema.parse({
			id: "canonical-video-task",
			kind: "image_to_video",
			status: "failed",
			assets: [],
			raw: { error: "provider rejected" },
		});

		await recordVendorCallFromTaskResult(context, {
			userId: "user-1",
			vendor: "muse:ark",
			taskKind: "image_to_video",
			result,
		});

		expect(mocks.upsertVendorCallLogFinal).toHaveBeenCalledTimes(1);
		expect(mocks.upsertVendorCallLogFinal).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ vendor: "muse:ark", taskId: "canonical-video-task" }),
		);
	});

	it("polling terminal sync updates logs without finalizing credits again", async () => {
		const result = TaskResultSchema.parse({
			id: "polled-video-task",
			kind: "image_to_video",
			status: "succeeded",
			assets: [{ type: "video", url: "https://assets.example/video.mp4" }],
			raw: {},
		});

		await recordVendorCallLogFromTaskResult(context, {
			userId: "user-1",
			vendor: "muse:muse",
			taskKind: "image_to_video",
			result,
		});

		expect(mocks.upsertVendorCallLogFinal).toHaveBeenCalledTimes(1);
		expect(mocks.resolveTeamCreditsCostForTask).not.toHaveBeenCalled();
		expect(mocks.settleTeamCreditsOnSuccess).not.toHaveBeenCalled();
		expect(mocks.releaseTeamCreditsOnFailure).not.toHaveBeenCalled();
	});
});

// —— EXP-94 改进点 2：requestId 取值不变量与两段式透传（api-contract §4 #2/#3）——

describe("resolveTaskTriggerRequestId 取值不变量（synthetic 禁入）", () => {
	it("worker 读回显式值 → 使用读回值（优先级最高）", () => {
		const c = buildStoredContext({
			taskTriggerRequestId: "real-trigger-req",
			requestId: "async-image:task_1", // synthetic，禁止进入取值链
		});
		expect(resolveTaskTriggerRequestId(c)).toBe("real-trigger-req");
	});

	it("worker 读回显式 null（诚实降级）→ null，synthetic requestId 不落入", () => {
		const c = buildStoredContext({
			taskTriggerRequestId: null,
			requestId: "async-image:task_2",
		});
		expect(resolveTaskTriggerRequestId(c)).toBeNull();
	});

	it("真实请求 context（无显式置位）→ c.get(requestId)", () => {
		const c = buildStoredContext({ requestId: "9f2e1d7c-real-uuid" });
		expect(resolveTaskTriggerRequestId(c)).toBe("9f2e1d7c-real-uuid");
	});

	it("两值皆无 → null（不猜测）", () => {
		const c = buildStoredContext({});
		expect(resolveTaskTriggerRequestId(c)).toBeNull();
	});
});

describe("recordVendorCall* 透传 requestId 至 upsert 入参", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.upsertVendorCallLogFinal.mockResolvedValue(undefined);
		mocks.upsertVendorCallLogPayloads.mockResolvedValue(undefined);
	});

	it("终态写入携带解析出的 requestId", async () => {
		const result = TaskResultSchema.parse({
			id: "with-request-id-task",
			kind: "image_to_video",
			status: "failed",
			assets: [],
			raw: { failureReason: "upstream 502" },
		});
		const c = buildStoredContext({ requestId: "trigger-req-1" });
		await recordVendorCallLogFromTaskResult(c, {
			userId: "user-1",
			vendor: "muse",
			taskKind: "image_to_video",
			result,
		});
		expect(mocks.upsertVendorCallLogFinal).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ requestId: "trigger-req-1" }),
		);
	});

	it("worker 显式 null → upsert 收到 requestId null（create 写 NULL）", async () => {
		const result = TaskResultSchema.parse({
			id: "null-request-id-task",
			kind: "image_to_video",
			status: "failed",
			assets: [],
			raw: { failureReason: "x" },
		});
		const c = buildStoredContext({ taskTriggerRequestId: null, requestId: "async-image:null-req-task" });
		await recordVendorCallPayloads(c, {
			userId: "user-1",
			vendor: "muse",
			taskId: "null-request-id-task",
			request: { a: 1 },
			upstreamResponse: { b: 2 },
		});
		expect(mocks.upsertVendorCallLogPayloads).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ requestId: null }),
		);
	});
});

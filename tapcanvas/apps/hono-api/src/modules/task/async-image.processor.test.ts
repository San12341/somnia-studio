import { beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkerEnv } from "../../types";
import type { AsyncImageQueueJob } from "./async-image.queue";

const queueMocks = vi.hoisted(() => ({
	enqueueAsyncImageTask: vi.fn(),
}));

const taskStatusMocks = vi.hoisted(() => ({
	getTaskStatusByIdentity: vi.fn(),
	listTaskStatusesByProvider: vi.fn(),
	requeueStaleClaimedTaskStatuses: vi.fn(),
	tryClaimTaskStatus: vi.fn(),
	upsertTaskStatus: vi.fn(),
}));

const taskResultMocks = vi.hoisted(() => ({
	createTaskResultWithDurableDispatch: vi.fn(),
	failTaskResultIfNonTerminal: vi.fn(),
	getTaskResultByTaskId: vi.fn(),
	tryClaimTaskResult: vi.fn(),
	upsertTaskResult: vi.fn(),
}));

const taskServiceMocks = vi.hoisted(() => ({
	runGenericTaskForVendor: vi.fn(),
}));

vi.mock("./async-image.queue", async (importOriginal) => ({
	...(await importOriginal<typeof import("./async-image.queue")>()),
	enqueueAsyncImageTask: queueMocks.enqueueAsyncImageTask,
}));

vi.mock("./task-status.repo", async (importOriginal) => ({
	...(await importOriginal<typeof import("./task-status.repo")>()),
	...taskStatusMocks,
}));

vi.mock("./task-result.repo", () => taskResultMocks);

vi.mock("./task.service", () => taskServiceMocks);

import {
	ASYNC_IMAGE_DISPATCH_PROVIDER,
	buildAsyncImageDispatchContract,
	buildAsyncImageFailedResult,
	buildAsyncImageQueuedResult,
	buildAsyncImageRunningResult,
	buildAsyncImageSucceededResult,
	dispatchAsyncImageTask,
	parseAsyncImageDispatchContractV1,
	processAsyncImageTask,
	sweepAsyncImageDispatches,
} from "./async-image.processor";
import { TaskResultSchema } from "./task.schemas";

function queueJob(overrides: Partial<AsyncImageQueueJob> = {}): AsyncImageQueueJob {
	return {
		taskId: "task-1",
		userId: "user-1",
		request: {
			kind: "text_to_image",
			prompt: "真实小城黄昏",
			extras: { modelKey: "gpt-image-2" },
		},
		activeTeamId: "personal",
		apiKeyBillingTeamId: null,
		apiKeyId: "key-1",
		enqueuedAt: "2026-08-14T00:00:00.000Z",
		...overrides,
	};
}

function queueJobWithGenerationContext(): AsyncImageQueueJob {
	return queueJob({
		request: {
			kind: "text_to_image",
			prompt: "真实小城黄昏",
			extras: {
				modelKey: "gpt-image-2",
				generationContext: {
					projectId: "project-1",
					nodeId: "node-1",
				},
			},
		},
	});
}

function workerEnv(): WorkerEnv {
	return { DB: {} } as WorkerEnv;
}

beforeEach(() => {
	vi.clearAllMocks();
	queueMocks.enqueueAsyncImageTask.mockResolvedValue({
		queueName: "tapcanvas-async-image",
		queueJobId: "queue-job-1",
	});
	taskStatusMocks.tryClaimTaskStatus.mockResolvedValue(true);
	taskStatusMocks.upsertTaskStatus.mockResolvedValue(undefined);
	taskStatusMocks.requeueStaleClaimedTaskStatuses.mockResolvedValue(0);
	taskStatusMocks.listTaskStatusesByProvider.mockResolvedValue([]);
	taskStatusMocks.getTaskStatusByIdentity.mockResolvedValue(null);
	taskResultMocks.createTaskResultWithDurableDispatch.mockResolvedValue(undefined);
	taskResultMocks.failTaskResultIfNonTerminal.mockResolvedValue(true);
	taskResultMocks.tryClaimTaskResult.mockResolvedValue(true);
	taskResultMocks.upsertTaskResult.mockResolvedValue(undefined);
});

describe("async image durable task results", () => {
	it("exposes only the stable task id through queued and running states", () => {
		const job = queueJob();
		expect(buildAsyncImageQueuedResult(job)).toMatchObject({
			id: "task-1",
			status: "queued",
			raw: { provider: "task_store", queueName: "tapcanvas-async-image" },
		});
		expect(buildAsyncImageRunningResult(job, "2026-08-14T00:00:01.000Z")).toMatchObject({
			id: "task-1",
			status: "running",
		});
	});

	it("preserves hosted assets and upstream identity at success", () => {
		const result = buildAsyncImageSucceededResult(
			queueJob(),
			{
				id: "task-1",
				kind: "text_to_image",
				status: "succeeded",
				assets: [{ type: "image", url: "https://assets.example/image.png" }],
				raw: { upstreamTaskId: "provider-task-1" },
			},
			"2026-08-14T00:01:00.000Z",
		);

		expect(result).toMatchObject({
			id: "task-1",
			status: "succeeded",
			assets: [{ url: "https://assets.example/image.png" }],
			raw: { upstreamTaskId: "provider-task-1" },
		});
	});

	it("preserves generation context through queued, running, succeeded, and failed states", () => {
		const job = queueJobWithGenerationContext();
		const expectedRaw = {
			generationContext: {
				projectId: "project-1",
				nodeId: "node-1",
			},
		};

		expect(buildAsyncImageQueuedResult(job).raw).toMatchObject(expectedRaw);
		expect(buildAsyncImageRunningResult(
			job,
			"2026-08-14T00:00:01.000Z",
		).raw).toMatchObject(expectedRaw);
		expect(buildAsyncImageSucceededResult(job, {
			id: "provider-task-1",
			kind: "text_to_image",
			status: "succeeded",
			assets: [{ type: "image", url: "https://assets.example/image.png" }],
			raw: { upstreamTaskId: "provider-task-1" },
		}, "2026-08-14T00:01:00.000Z").raw).toMatchObject(expectedRaw);
		expect(buildAsyncImageFailedResult(
			job,
			new Error("upstream unavailable"),
			"2026-08-14T00:01:00.000Z",
		).raw).toMatchObject(expectedRaw);
	});

	it("rejects a false success without a deliverable asset", () => {
		expect(() => buildAsyncImageSucceededResult(
			queueJob(),
			{
				id: "task-1",
				kind: "text_to_image",
				status: "succeeded",
				assets: [],
				raw: null,
			},
			"2026-08-14T00:01:00.000Z",
		)).toThrow("without deliverable assets");
	});

	it("stores explicit terminal failure evidence", () => {
		const error = Object.assign(new Error("upstream unavailable"), {
			code: "upstream_unavailable",
		});
		expect(buildAsyncImageFailedResult(
			queueJob(),
			error,
			"2026-08-14T00:01:00.000Z",
		)).toMatchObject({
			id: "task-1",
			status: "failed",
			raw: {
				failureReason: "upstream unavailable",
				code: "upstream_unavailable",
			},
		});
	});
});

describe("async image durable dispatch", () => {
	it("round-trips the exact existing queue job through the durable contract", () => {
		const contract = buildAsyncImageDispatchContract(queueJob());
		expect(parseAsyncImageDispatchContractV1(JSON.stringify(contract))).toEqual(contract);
		expect(parseAsyncImageDispatchContractV1({ ...contract, version: 2 })).toBeNull();
	});

	it("claims one waiting dispatch, enqueues the same job and completes the outbox", async () => {
		const contract = buildAsyncImageDispatchContract(queueJob());
		await expect(dispatchAsyncImageTask(workerEnv(), contract)).resolves.toBe("dispatched");

		expect(taskStatusMocks.tryClaimTaskStatus).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				taskId: "task-1",
				provider: ASYNC_IMAGE_DISPATCH_PROVIDER,
			}),
		);
		expect(queueMocks.enqueueAsyncImageTask).toHaveBeenCalledWith(contract.job);
		expect(taskStatusMocks.upsertTaskStatus).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ status: "completed", completedAt: expect.any(String) }),
		);
	});

	it("keeps a failed Redis handoff in the same durable outbox for bounded retry", async () => {
		queueMocks.enqueueAsyncImageTask.mockRejectedValueOnce(new Error("redis unavailable"));
		const contract = buildAsyncImageDispatchContract(queueJob());

		await expect(dispatchAsyncImageTask(workerEnv(), contract)).resolves.toBe("waiting");
		expect(taskStatusMocks.upsertTaskStatus).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				status: "waiting",
				data: expect.objectContaining({ attempt: 1, lastError: "redis unavailable" }),
			}),
		);
	});

	it("reuses the worker sweep to recover a dispatch left before Redis enqueue", async () => {
		const contract = buildAsyncImageDispatchContract(queueJob());
		taskStatusMocks.requeueStaleClaimedTaskStatuses.mockResolvedValueOnce(1);
		taskStatusMocks.listTaskStatusesByProvider.mockResolvedValueOnce([{
			id: "dispatch-row-1",
			task_id: contract.job.taskId,
			provider: ASYNC_IMAGE_DISPATCH_PROVIDER,
			user_id: contract.job.userId,
			status: "waiting",
			data: JSON.stringify(contract),
			created_at: contract.createdAt,
			updated_at: contract.createdAt,
			completed_at: null,
		}]);

		await expect(sweepAsyncImageDispatches({ env: workerEnv() })).resolves.toMatchObject({
			scanned: 1,
			dispatched: 1,
			recoveredClaims: 1,
		});
		expect(queueMocks.enqueueAsyncImageTask).toHaveBeenCalledTimes(1);
	});
});

// —— EXP-94 改进点 2：worker 读回链（两段式第二段，api-contract §4 #3/#4）——

describe("async image worker trigger-request readback", () => {
	function succeededProviderResult() {
		return TaskResultSchema.parse({
			id: "task-1",
			kind: "text_to_image",
			status: "succeeded",
			assets: [{ type: "image", url: "https://assets.example/x.png" }],
			raw: {},
		});
	}

	function stubClaimedTask() {
		taskResultMocks.getTaskResultByTaskId.mockResolvedValue({
			user_id: "user-1",
			task_id: "task-1",
			vendor: "muse",
			kind: "text_to_image",
			status: "queued",
			result: JSON.stringify({
				id: "task-1",
				kind: "text_to_image",
				status: "queued",
				assets: [],
				raw: {},
			}),
			created_at: "2026-12-30T08:00:00.000Z",
			updated_at: "2026-12-30T08:00:00.000Z",
			completed_at: null,
		});
		taskServiceMocks.runGenericTaskForVendor.mockResolvedValue(succeededProviderResult());
	}

	it("执行前按 (task_id, async_image_dispatch) 读回 request_id 并经 options 透传", async () => {
		stubClaimedTask();
		taskStatusMocks.getTaskStatusByIdentity.mockResolvedValue({
			task_id: "task-1",
			provider: ASYNC_IMAGE_DISPATCH_PROVIDER,
			request_id: "req-from-registration",
		});

		await processAsyncImageTask(workerEnv(), queueJob());

		expect(taskStatusMocks.getTaskStatusByIdentity).toHaveBeenCalledWith(
			workerEnv().DB,
			{ taskId: "task-1", provider: ASYNC_IMAGE_DISPATCH_PROVIDER },
		);
		const options = taskServiceMocks.runGenericTaskForVendor.mock.calls[0]?.[4];
		expect(options).toEqual(
			expect.objectContaining({ forceTaskId: "task-1", triggerRequestId: "req-from-registration" }),
		);
	});

	it("读回 NULL（历史行/读回失败）→ triggerRequestId 显式 null 诚实降级（synthetic 不落入）", async () => {
		stubClaimedTask();
		taskStatusMocks.getTaskStatusByIdentity.mockResolvedValue({
			task_id: "task-1",
			provider: ASYNC_IMAGE_DISPATCH_PROVIDER,
			request_id: null,
		});

		await processAsyncImageTask(workerEnv(), queueJob());

		const options = taskServiceMocks.runGenericTaskForVendor.mock.calls[0]?.[4];
		expect(options).toEqual(expect.objectContaining({ triggerRequestId: null }));
	});

	it("读回抛错（极端情况）→ 诚实降级 null，不阻断任务执行", async () => {
		stubClaimedTask();
		taskStatusMocks.getTaskStatusByIdentity.mockRejectedValue(new Error("db unreachable"));

		await processAsyncImageTask(workerEnv(), queueJob());

		const options = taskServiceMocks.runGenericTaskForVendor.mock.calls[0]?.[4];
		expect(options).toEqual(expect.objectContaining({ triggerRequestId: null }));
		expect(taskResultMocks.upsertTaskResult).toHaveBeenCalled();
	});
});

describe("EXP-95 originRequestId propagation (api-contract §4.2 C-1 / §7)", () => {
	function succeededProviderResult() {
		return TaskResultSchema.parse({
			id: "task-1",
			kind: "text_to_image",
			status: "succeeded",
			assets: [{ type: "image", url: "https://assets.example/x.png" }],
			raw: {},
		});
	}

	function stubClaimedTask() {
		taskResultMocks.getTaskResultByTaskId.mockResolvedValue({
			user_id: "user-1",
			task_id: "task-1",
			vendor: "muse",
			kind: "text_to_image",
			status: "queued",
			result: JSON.stringify({
				id: "task-1",
				kind: "text_to_image",
				status: "queued",
				assets: [],
				raw: {},
			}),
			created_at: "2026-12-30T08:00:00.000Z",
			updated_at: "2026-12-30T08:00:00.000Z",
			completed_at: null,
		});
		taskServiceMocks.runGenericTaskForVendor.mockResolvedValue(succeededProviderResult());
	}

	it("payload 带原始 originRequestId → 合成 context 取原值（原始 ID 优先）", async () => {
		stubClaimedTask();

		await processAsyncImageTask(workerEnv(), queueJob({ originRequestId: "req-http-42" }));

		const c = taskServiceMocks.runGenericTaskForVendor.mock.calls[0]?.[0];
		expect(c.get("requestId")).toBe("req-http-42");
	});

	it("无 originRequestId（旧 payload v1 形态重放）→ 回退合成 ID async-image-<taskId>（`-` 形态，OP-5），不报错", async () => {
		stubClaimedTask();

		await processAsyncImageTask(workerEnv(), queueJob());

		const c = taskServiceMocks.runGenericTaskForVendor.mock.calls[0]?.[0];
		expect(c.get("requestId")).toBe("async-image-task-1");
		expect(c.get("requestId")).not.toContain(":");
	});

	it("originRequestId 全白名单外字符 → §1.3 清洗后为空回退合成 ID（接收端降级）", async () => {
		stubClaimedTask();

		await processAsyncImageTask(workerEnv(), queueJob({ originRequestId: ":://::" }));

		const c = taskServiceMocks.runGenericTaskForVendor.mock.calls[0]?.[0];
		expect(c.get("requestId")).toBe("async-image-task-1");
	});
});

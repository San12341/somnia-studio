import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "../../types";

const prismaMocks = {
	findUnique: vi.fn(),
	upsert: vi.fn(),
};

import { createTaskStatusIfAbsent, upsertTaskStatus } from "./task-status.repo";

function createDbMock(): PrismaClient {
	return {
		task_statuses: {
			findUnique: prismaMocks.findUnique,
			upsert: prismaMocks.upsert,
			create: vi.fn(),
		},
	} as unknown as PrismaClient;
}

beforeEach(() => {
	vi.clearAllMocks();
	prismaMocks.findUnique.mockResolvedValue(null);
	prismaMocks.upsert.mockResolvedValue(undefined);
});

// —— EXP-94 改进点 2：task_statuses 同规约（api-contract §4 #1/#2）——
// create 分支持真 context 一次写入；update 分支一律不带该列（BR-94-6）。

describe("upsertTaskStatus request_id 规约", () => {
	it("create 分支写入传入的 requestId", async () => {
		await upsertTaskStatus(createDbMock(), {
			taskId: "task-1",
			provider: "async_image_dispatch",
			userId: "user-1",
			status: "waiting",
			data: {},
			requestId: "real-request-uuid",
			nowIso: "2026-12-30T08:00:00.000Z",
		});
		const call = prismaMocks.upsert.mock.calls[0]?.[0];
		expect(call?.create?.request_id).toBe("real-request-uuid");
		expect(call?.update).not.toHaveProperty("request_id");
	});

	it("未传 requestId（worker/合成 context）→ create 写 NULL；update 分支不含该列", async () => {
		await upsertTaskStatus(createDbMock(), {
			taskId: "task-2",
			provider: "agent_continuation",
			userId: "user-1",
			status: "waiting",
			nowIso: "2026-12-30T08:00:00.000Z",
		});
		const call = prismaMocks.upsert.mock.calls[0]?.[0];
		expect(call?.create?.request_id).toBeNull();
		expect(call?.update).not.toHaveProperty("request_id");
	});
});

describe("createTaskStatusIfAbsent request_id 规约", () => {
	it("create 写入传入的 requestId", async () => {
		const db = createDbMock();
		const created = await createTaskStatusIfAbsent(db, {
			taskId: "task-3",
			provider: "async_image_dispatch",
			userId: "user-1",
			status: "waiting",
			requestId: "real-request-uuid-2",
			nowIso: "2026-12-30T08:00:00.000Z",
		});
		expect(created).toBe(true);
		const data = (db.task_statuses.create as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.data;
		expect(data?.request_id).toBe("real-request-uuid-2");
	});

	it("未传 requestId → create 写 NULL（agent continuation 域行）", async () => {
		const db = createDbMock();
		await createTaskStatusIfAbsent(db, {
			taskId: "task-4",
			provider: "agent_continuation",
			userId: "user-1",
			status: "waiting",
			nowIso: "2026-12-30T08:00:00.000Z",
		});
		const data = (db.task_statuses.create as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.data;
		expect(data?.request_id).toBeNull();
	});
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const authMocks = vi.hoisted(() => ({
	resolveAuth: vi.fn(),
	tryGetUserDbAuthState: vi.fn(),
}));
const repoMocks = vi.hoisted(() => ({
	getRequestLogDetail: vi.fn(),
	listApiRequestLogsPage: vi.fn(),
}));
const mappingMocks = vi.hoisted(() => ({
	listTasksByRequestId: vi.fn(),
	resolveRequestIdByMuseTaskId: vi.fn(),
	resolveRequestIdByVendorTaskId: vi.fn(),
}));
const metricsMocks = vi.hoisted(() => ({
	readRequestMetricsSeries: vi.fn(),
	resolveSlowThresholdMs: vi.fn(() => 30_000),
}));
const countersMock = vi.hoisted(() => ({
	readRecentErrorLogCounts: vi.fn(),
}));

vi.mock("../../middleware/auth", () => ({
	resolveAuth: authMocks.resolveAuth,
	tryGetUserDbAuthState: authMocks.tryGetUserDbAuthState,
}));
vi.mock("./request-logs.repo", () => repoMocks);
vi.mock("./task-mapping.repo", () => mappingMocks);
vi.mock("./request-metrics", () => metricsMocks);
vi.mock("./error-log-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("./error-log-policy")>()),
	readRecentErrorLogCounts: countersMock.readRecentErrorLogCounts,
}));

import { observabilityRouter } from "./observability.routes";

function buildApp(): Hono {
	const app = new Hono();
	app.route("/admin/observability", observabilityRouter);
	return app;
}

/** 路由守卫读 c.env.DB（auth 状态查询入参），测试环境注入占位绑定 */
const TEST_ENV = { DB: {} };

function request(app: Hono, path: string) {
	return app.request(path, { method: "GET" }, TEST_ENV);
}

function adminSession() {
	authMocks.resolveAuth.mockResolvedValue({ payload: { sub: "admin-1" } });
	authMocks.tryGetUserDbAuthState.mockResolvedValue({ role: "admin", disabled: false, deletedAt: null });
}

beforeEach(() => {
	vi.clearAllMocks();
	metricsMocks.readRequestMetricsSeries.mockResolvedValue({ points: [] });
	countersMock.readRecentErrorLogCounts.mockResolvedValue({
		droppedRecent: 0,
		persistFailedRecent: 0,
	});
});

// —— EXP-94 权限回归（AC-94-14）：新端点纳入 admin 守卫组，401/403 语义同构 ——

describe("admin guard（OBS-05 / OBS-06 / OBS-03 meta）", () => {
	it("未登录 → 401 unauthorized（OBS-05）", async () => {
		authMocks.resolveAuth.mockResolvedValue(null);
		const res = await request(buildApp(), "/admin/observability/tasks/by-request/req-1");
		expect(res.status).toBe(401);
		const body = await res.json();
		expect(body.code).toBe("unauthorized");
	});

	it("已登录非 admin → 403 forbidden（OBS-06）", async () => {
		authMocks.resolveAuth.mockResolvedValue({ payload: { sub: "u1" } });
		authMocks.tryGetUserDbAuthState.mockResolvedValue({ role: "user", disabled: false, deletedAt: null });
		const res = await request(buildApp(), "/admin/observability/requests/by-task?source=vendor&taskId=t1");
		expect(res.status).toBe(403);
		const body = await res.json();
		expect(body.code).toBe("forbidden");
	});

	it("非 admin 访问 OBS-03（meta 增量所在端点）→ 403（既有守卫不变）", async () => {
		authMocks.resolveAuth.mockResolvedValue({ payload: { sub: "u1" } });
		authMocks.tryGetUserDbAuthState.mockResolvedValue({ role: "user", disabled: false, deletedAt: null });
		const res = await request(buildApp(), "/admin/observability/request-logs");
		expect(res.status).toBe(403);
	});
});

// —— EXP-94 OBS-05（EC-94-02 恒 200 / 空数组诚实态；EC-94-03 上限由 repo 层钳制）——

describe("OBS-05 GET /tasks/by-request/:requestId", () => {
	it("有映射 → 200 { tasks: [...] } 字段逐一枚举", async () => {
		adminSession();
		mappingMocks.listTasksByRequestId.mockResolvedValue([
			{
				taskId: "row_123",
				vendor: "muse",
				taskKind: "image",
				status: "failed",
				startedAt: "2026-12-30T07:58:13.000Z",
			},
		]);
		const res = await request(buildApp(), "/admin/observability/tasks/by-request/9f2e1d7c");
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = await res.json();
		expect(body).toEqual({
			tasks: [
				{
					taskId: "row_123",
					vendor: "muse",
					taskKind: "image",
					status: "failed",
					startedAt: "2026-12-30T07:58:13.000Z",
				},
			],
		});
	});

	it("无映射 → 200 空数组（EC-94-02：不用 404）", async () => {
		adminSession();
		mappingMocks.listTasksByRequestId.mockResolvedValue([]);
		const res = await request(buildApp(), "/admin/observability/tasks/by-request/no-mapping");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({ tasks: [] });
	});
});

// —— EXP-94 OBS-06（EC-94-04 三态分离 / 400 校验）——

describe("OBS-06 GET /requests/by-task", () => {
	it("source=vendor 命中 → 200 { requestId }（形态一）", async () => {
		adminSession();
		mappingMocks.resolveRequestIdByVendorTaskId.mockResolvedValue("req-abc");
		const res = await request(buildApp(), "/admin/observability/requests/by-task?source=vendor&taskId=row_1");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ requestId: "req-abc" });
	});

	it("source=vendor 无行 → { requestId: null }（无 reason）", async () => {
		adminSession();
		mappingMocks.resolveRequestIdByVendorTaskId.mockResolvedValue(null);
		const res = await request(buildApp(), "/admin/observability/requests/by-task?source=vendor&taskId=ghost");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ requestId: null });
	});

	it("source=muse pid 无记录 → { requestId: null, reason: 'not_mapped' }（形态三）", async () => {
		adminSession();
		mappingMocks.resolveRequestIdByMuseTaskId.mockResolvedValue({ mapped: false, requestId: null });
		const res = await request(buildApp(), "/admin/observability/requests/by-task?source=muse&taskId=tid_1");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ requestId: null, reason: "not_mapped" });
	});

	it("source=muse 映射列 NULL → { requestId: null }（形态二，无 reason 字段）", async () => {
		adminSession();
		mappingMocks.resolveRequestIdByMuseTaskId.mockResolvedValue({ mapped: true, requestId: null });
		const res = await request(buildApp(), "/admin/observability/requests/by-task?source=muse&taskId=tid_2");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({ requestId: null });
		expect(body).not.toHaveProperty("reason");
	});

	it("source 非法枚举 → 400 invalid_query", async () => {
		adminSession();
		const res = await request(buildApp(), "/admin/observability/requests/by-task?source=bogus&taskId=t1");
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.code).toBe("invalid_query");
	});

	it("taskId 缺失 → 400 invalid_query", async () => {
		adminSession();
		const res = await request(buildApp(), "/admin/observability/requests/by-task?source=vendor");
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.code).toBe("invalid_query");
	});
});

// —— EXP-94 Δ1：OBS-03 meta.errorLog 五字段（EC-94-01 换算 / NB-2 聚合透出）——

describe("OBS-03 meta.errorLog", () => {
	it("meta 增补 errorLog 五字段（既有 slowThresholdMs 保留、items 结构不变）", async () => {
		adminSession();
		repoMocks.listApiRequestLogsPage.mockResolvedValue({ items: [], total: 0 });
		countersMock.readRecentErrorLogCounts.mockResolvedValue({
			droppedRecent: 3,
			persistFailedRecent: 1,
		});
		const res = await request(buildApp(), "/admin/observability/request-logs");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.meta).toEqual({
			slowThresholdMs: 30_000,
			errorLog: {
				enabled: true,
				sampleRate4xx: 0.25,
				rateLimitPerMin: 120,
				droppedRecent: 3,
				persistFailedRecent: 1,
			},
		});
		// 既有响应结构不变：items / page / pageSize / total 四键仍在外层
		expect(body).toMatchObject({ items: [], page: 1, pageSize: 100, total: 0 });
	});
});

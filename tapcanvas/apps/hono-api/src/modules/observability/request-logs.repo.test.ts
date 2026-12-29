import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
const count = vi.fn();
const findUnique = vi.fn();

vi.mock("../../platform/node/prisma", () => ({
	getPrismaClient: () => ({
		api_request_logs: { findMany, count, findUnique },
	}),
}));

import { getRequestLogDetail, listApiRequestLogsPage } from "./request-logs.repo";

beforeEach(() => {
	vi.clearAllMocks();
});

describe("listApiRequestLogsPage", () => {
	it("builds the full filter where-clause and pagination", async () => {
		findMany.mockResolvedValue([]);
		count.mockResolvedValue(0);

		await listApiRequestLogsPage(null as never, {
			page: 3,
			pageSize: 50,
			sinceIso: "2026-12-29T00:00:00.000Z",
			untilIso: "2026-12-30T00:00:00.000Z",
			method: "post",
			statusClass: "5xx",
			pathPrefix: "/v1/images",
			userId: "u_123",
			abortedOnly: true,
			slowOnly: true,
			slowThresholdMs: 30_000,
		});

		expect(findMany).toHaveBeenCalledWith({
			select: {
				id: true,
				user_id: true,
				api_key_id: true,
				method: true,
				path: true,
				status: true,
				stage: true,
				aborted: true,
				started_at: true,
				finished_at: true,
				duration_ms: true,
			},
			where: {
				started_at: {
					gte: "2026-12-29T00:00:00.000Z",
					lt: "2026-12-30T00:00:00.000Z",
				},
				method: "post",
				status: { gte: 500 },
				path: { startsWith: "/v1/images" },
				user_id: "u_123",
				aborted: 1,
				duration_ms: { gte: 30_000 },
			},
			orderBy: { started_at: "desc" },
			skip: 100,
			take: 50,
		});
	});

	it("maps status classes 2xx/4xx and omits absent filters", async () => {
		findMany.mockResolvedValue([]);
		count.mockResolvedValue(0);

		await listApiRequestLogsPage(null as never, {
			page: 1,
			pageSize: 100,
			sinceIso: null,
			untilIso: null,
			statusClass: "2xx",
		});

		const arg = findMany.mock.calls[0]?.[0] as { where: Record<string, unknown> };
		expect(arg.where.status).toEqual({ gte: 200, lte: 299 });
		expect(arg.where).not.toHaveProperty("method");
		expect(arg.where).not.toHaveProperty("path");
		expect(arg.where).not.toHaveProperty("user_id");
		expect(arg.where).not.toHaveProperty("aborted");
		expect(arg.where).not.toHaveProperty("duration_ms");

		await listApiRequestLogsPage(null as never, {
			page: 1,
			pageSize: 100,
			sinceIso: null,
			untilIso: null,
			statusClass: "4xx",
		});
		const arg2 = findMany.mock.calls[1]?.[0] as { where: Record<string, unknown> };
		expect(arg2.where.status).toEqual({ gte: 400, lte: 499 });
	});

	it("clamps page/pageSize defensively at the repo layer (route validates first)", async () => {
		findMany.mockResolvedValue([]);
		count.mockResolvedValue(0);

		await listApiRequestLogsPage(null as never, { page: 0, pageSize: 501 });
		const arg = findMany.mock.calls[0]?.[0] as { skip: number; take: number };
		expect(arg.skip).toBe(0);
		expect(arg.take).toBe(500);
	});

	it("applies slowOnly with the current threshold only (no threshold → no slow filter)", async () => {
		findMany.mockResolvedValue([]);
		count.mockResolvedValue(0);

		await listApiRequestLogsPage(null as never, {
			page: 1,
			pageSize: 100,
			slowOnly: true,
			slowThresholdMs: 0,
		});
		const arg = findMany.mock.calls[0]?.[0] as { where: Record<string, unknown> };
		expect(arg.where).not.toHaveProperty("duration_ms");
	});
});

describe("getRequestLogDetail", () => {
	it("returns projected detail with parsed full trace", async () => {
		findUnique.mockResolvedValue({
			id: "req-1",
			user_id: "u_1",
			api_key_id: null,
			method: "POST",
			path: "/v1/images",
			status: null,
			stage: "muse_generate",
			aborted: 1,
			started_at: "2026-12-29T07:58:12.000Z",
			finished_at: "2026-12-29T07:59:13.000Z",
			duration_ms: 61234,
			trace_json: JSON.stringify({
				stage: "muse_generate",
				abortedAtMs: 59120,
				events: [
					{ atMs: 0, stage: "request:start" },
					{ atMs: 240, stage: "task:vendor:dispatch", meta: { vendor: "muse", taskKind: "image" } },
				],
			}),
		});

		const detail = await getRequestLogDetail(null as never, "req-1");
		expect(detail).toMatchObject({
			id: "req-1",
			userId: "u_1",
			apiKeyId: null,
			method: "POST",
			path: "/v1/images",
			status: null,
			stage: "muse_generate",
			aborted: true,
			startedAt: "2026-12-29T07:58:12.000Z",
			finishedAt: "2026-12-29T07:59:13.000Z",
			durationMs: 61234,
		});
		const trace = detail?.trace as { events?: Array<{ stage?: string }> };
		expect(trace.events?.[1]?.stage).toBe("task:vendor:dispatch");
	});

	it("passes the truncated wrapper through as-is (BR-3)", async () => {
		const wrapper = { truncated: true, originalLength: 24112, preview: '{"stage":' };
		findUnique.mockResolvedValue({
			id: "req-2",
			user_id: null,
			api_key_id: null,
			method: "GET",
			path: "/v1/videos",
			status: 500,
			stage: null,
			aborted: 0,
			started_at: "2026-12-29T07:00:00.000Z",
			finished_at: "2026-12-29T07:00:31.000Z",
			duration_ms: 31000,
			trace_json: JSON.stringify(wrapper),
		});

		const detail = await getRequestLogDetail(null as never, "req-2");
		expect(detail?.trace).toEqual(wrapper);
	});

	it("returns null when the id is missing or not found (404 semantics)", async () => {
		findUnique.mockResolvedValue(null);
		expect(await getRequestLogDetail(null as never, "")).toBeNull();
		expect(await getRequestLogDetail(null as never, "   ")).toBeNull();
		expect(await getRequestLogDetail(null as never, "no-such-id")).toBeNull();
	});

	it("returns null trace on unparsable trace_json", async () => {
		findUnique.mockResolvedValue({
			id: "req-3",
			user_id: null,
			api_key_id: null,
			method: "GET",
			path: "/health/version",
			status: 200,
			stage: null,
			aborted: 0,
			started_at: "2026-12-29T07:00:00.000Z",
			finished_at: "2026-12-29T07:00:00.100Z",
			duration_ms: 100,
			trace_json: "{not-json",
		});
		const detail = await getRequestLogDetail(null as never, "req-3");
		expect(detail?.trace).toBeNull();
	});
});

import { afterEach, describe, expect, it } from "vitest";
// 运行时引入仅用于测试断言（instanceof / wire 伪 server）；M-1 type-only 红线约束的是生产代码 client.ts
import {
	Server,
	ServerCredentials,
	credentials,
	makeClientConstructor,
	Metadata,
} from "@grpc/grpc-js";

import {
	__resetMediaWorkerClientForTests,
	MEDIA_PROBE_DEFAULT_TIMEOUT_MS,
	buildCallOptions,
	buildWorkerMetadata,
	concatVideosViaMediaWorker,
	extractPosterViaMediaWorker,
	invokeGrpcUnary,
	isMediaWorkerEnabled,
	probeMediaViaMediaWorker,
	resolveMediaProbeTimeoutMs,
	transcodeProxyViaMediaWorkerStrict,
} from "./client";

const ENV_KEY = "MEDIA_WORKER_GRPC_ADDR";

describe("media-worker client env gating", () => {
	afterEach(() => {
		delete process.env[ENV_KEY];
		__resetMediaWorkerClientForTests();
	});

	it("is disabled when MEDIA_WORKER_GRPC_ADDR is unset", async () => {
		delete process.env[ENV_KEY];
		__resetMediaWorkerClientForTests();
		expect(isMediaWorkerEnabled()).toBe(false);
		await expect(
			extractPosterViaMediaWorker({ videoR2Key: "gen/x.mp4", userId: "u" }),
		).resolves.toBeNull();
		await expect(
			probeMediaViaMediaWorker({ videoR2Key: "gen/x.mp4" }),
		).resolves.toBeNull();
	});

	it("treats blank addr as disabled", () => {
		process.env[ENV_KEY] = "   ";
		__resetMediaWorkerClientForTests();
		expect(isMediaWorkerEnabled()).toBe(false);
	});

	it("fails explicitly when a required transcode path is not configured", async () => {
		delete process.env[ENV_KEY];
		__resetMediaWorkerClientForTests();
		await expect(
			transcodeProxyViaMediaWorkerStrict({ videoUrl: "https://example.com/video.mp4" }),
		).rejects.toThrow("MEDIA_WORKER_GRPC_ADDR 未配置");
	});

	it("fails explicitly when the required workflow concat path is not configured", async () => {
		delete process.env[ENV_KEY];
		__resetMediaWorkerClientForTests();
		await expect(
			concatVideosViaMediaWorker({
				clips: [
					{ url: "https://example.com/clip-1.mp4" },
					{ url: "https://example.com/clip-2.mp4" },
				],
				userId: "u",
				xfadeSeconds: 0,
				colorMatch: false,
			}),
		).rejects.toThrow("MEDIA_WORKER_GRPC_ADDR 未配置");
	});

	it("reports enabled when addr is set", () => {
		process.env[ENV_KEY] = "media-worker:9090";
		__resetMediaWorkerClientForTests();
		expect(isMediaWorkerEnabled()).toBe(true);
	});
});

describe("media-worker probe budget", () => {
	afterEach(() => {
		delete process.env.MEDIA_PROBE_TIMEOUT_MS;
	});

	it("defaults to a budget that covers a full asset download plus probe", () => {
		// 探测成本是「整份资产下载 + ffprobe」；8.5MB/15s 片段实测约 11s。
		expect(resolveMediaProbeTimeoutMs()).toBeGreaterThan(11_000);
		expect(resolveMediaProbeTimeoutMs()).toBe(MEDIA_PROBE_DEFAULT_TIMEOUT_MS);
	});

	it("honours an explicit caller budget over the environment", () => {
		process.env.MEDIA_PROBE_TIMEOUT_MS = "5000";
		expect(resolveMediaProbeTimeoutMs(45_000)).toBe(45_000);
	});

	it("honours the configured environment budget", () => {
		process.env.MEDIA_PROBE_TIMEOUT_MS = "90000";
		expect(resolveMediaProbeTimeoutMs()).toBe(90_000);
	});

	it("ignores unusable configured values instead of failing the probe", () => {
		process.env.MEDIA_PROBE_TIMEOUT_MS = "not-a-number";
		expect(resolveMediaProbeTimeoutMs()).toBe(MEDIA_PROBE_DEFAULT_TIMEOUT_MS);
		process.env.MEDIA_PROBE_TIMEOUT_MS = "-1";
		expect(resolveMediaProbeTimeoutMs()).toBe(MEDIA_PROBE_DEFAULT_TIMEOUT_MS);
	});
});

describe("media-worker gRPC trace metadata (EXP-95 api-contract §2.1 / §7)", () => {
	it("returns single-value string metadata under x-request-id for a clean id", () => {
		const md = buildWorkerMetadata("req-abc_123.v2");
		expect(md).toBeDefined();
		const values = md?.get("x-request-id") ?? [];
		expect(values).toHaveLength(1);
		expect(typeof values[0]).toBe("string");
		expect(values[0]).toBe("req-abc_123.v2");
	});

	it("sanitizes forbidden characters (incl. ':') then truncates to 128", () => {
		const md = buildWorkerMetadata(`  ab:c:def/${"x".repeat(140)}  `);
		const values = md?.get("x-request-id") ?? [];
		// trim → 剔除 ':' '/' → "abcdef" + 140x = 146 → slice(0,128) → "abcdef" + 122x
		expect(values[0]).toBe(`abcdef${"x".repeat(122)}`);
	});

	it("returns undefined for missing / empty / all-forbidden ids (Leader steer: ':::::' → undefined)", () => {
		expect(buildWorkerMetadata(undefined)).toBeUndefined();
		expect(buildWorkerMetadata(null)).toBeUndefined();
		expect(buildWorkerMetadata("")).toBeUndefined();
		expect(buildWorkerMetadata("   ")).toBeUndefined();
		expect(buildWorkerMetadata(":::::")).toBeUndefined();
		expect(buildWorkerMetadata(":://::")).toBeUndefined();
	});

	it("never emits binary values or -bin keys (M-2) and uses set() single-value semantics (M-3)", () => {
		const md = buildWorkerMetadata("req-1");
		expect(md).toBeDefined();
		const values = md?.get("x-request-id") ?? [];
		expect(values).toHaveLength(1);
		expect(Buffer.isBuffer(values[0])).toBe(false);
		expect(md?.get("x-request-id-bin")).toHaveLength(0);
	});

	it("builds options with deadline only — metadata is a positional arg, never an options key (DEF-95-01 root-cause note)", () => {
		const deadline = new Date();
		const options = buildCallOptions(deadline);
		expect(Object.keys(options)).toEqual(["deadline"]);
		expect("metadata" in options).toBe(false);
	});
});

describe("media-worker gRPC positional invocation (DEF-95-01 修复, api-contract §2.1/§7)", () => {
	const clientStub = {} as Parameters<typeof invokeGrpcUnary>[1];

	function captureFn(): { calls: unknown[][]; fn: Parameters<typeof invokeGrpcUnary>[0] } {
		const calls: unknown[][] = [];
		const fn = function (this: unknown, ...callArgs: unknown[]) {
			calls.push(callArgs);
		} as unknown as Parameters<typeof invokeGrpcUnary>[0];
		return { calls, fn };
	}

	it("passes a Metadata instance as 2nd positional arg and options as 3rd when id present", () => {
		const { calls, fn } = captureFn();
		const deadline = new Date(Date.now() + 1000);
		const cb = () => {};
		const req = { source: { url: "u" } };
		invokeGrpcUnary(fn, clientStub, req, deadline, "req-1", cb);
		expect(calls).toHaveLength(1);
		const args = calls[0] ?? [];
		// 捕获含 req：[req, metadata, options, callback]（四参位置形态）
		expect(args).toHaveLength(4);
		expect(args[0]).toBe(req);
		const [metadata, options, callback] = args.slice(1) as [Metadata, { deadline: Date }, () => void];
		expect(metadata).toBeInstanceOf(Metadata);
		expect(metadata.get("x-request-id")).toEqual(["req-1"]);
		expect(options).not.toBeInstanceOf(Metadata);
		expect(options.deadline).toBe(deadline);
		expect("metadata" in options).toBe(false);
		expect(callback).toBe(cb);
	});

	it("sanitizes the id before it reaches the wire (contract §1.3, ':' stripped)", () => {
		const { calls, fn } = captureFn();
		invokeGrpcUnary(
			fn,
			clientStub,
			{},
			new Date(),
			`  ab:c/${"x".repeat(140)}  `,
			() => {},
		);
		const [metadata] = (calls[0] ?? []).slice(1) as [Metadata];
		expect(metadata).toBeInstanceOf(Metadata);
		// "  ab:c/xxx…  " → trim → 剔除 ':' '/' → "abc"+140x = 143 → slice(0,128) → "abc"+125x
		expect(metadata.get("x-request-id")).toEqual([`abc${"x".repeat(125)}`]);
	});

	it("passes options as 2nd positional arg (no metadata position) when no id (M-4)", () => {
		const { calls, fn } = captureFn();
		const deadline = new Date(Date.now() + 1000);
		const cb = () => {};
		const req = {};
		invokeGrpcUnary(fn, clientStub, req, deadline, undefined, cb);
		expect(calls).toHaveLength(1);
		const args = calls[0] ?? [];
		// 捕获含 req：[req, options, callback]（三参形态）
		expect(args).toHaveLength(3);
		expect(args[0]).toBe(req);
		const [second, callback] = args.slice(1) as [{ deadline: Date }, () => void];
		expect(second).not.toBeInstanceOf(Metadata);
		expect(second.deadline).toBe(deadline);
		expect("metadata" in second).toBe(false);
		expect(callback).toBe(cb);
	});

	it("does not pass an empty Metadata instance for an all-forbidden id (M-4 red line, ':::::' → no metadata position)", () => {
		const { calls, fn } = captureFn();
		invokeGrpcUnary(fn, clientStub, {}, new Date(), ":::::", () => {});
		const args = calls[0] ?? [];
		expect(args).toHaveLength(3);
		expect(args[1]).not.toBeInstanceOf(Metadata);
	});

	it("deadline still travels with options in both forms", () => {
		const withId = captureFn();
		const withoutId = captureFn();
		const d1 = new Date(1000);
		const d2 = new Date(2000);
		invokeGrpcUnary(withId.fn, clientStub, {}, d1, "req-1", () => {});
		invokeGrpcUnary(withoutId.fn, clientStub, {}, d2, undefined, () => {});
		expect((withId.calls[0]?.[2] as { deadline: Date }).deadline).toBe(d1);
		expect((withoutId.calls[0]?.[1] as { deadline: Date }).deadline).toBe(d2);
	});
});

describe("media-worker gRPC wire-level metadata propagation (DEF-95-01 回归封死)", () => {
	// 真实 grpc-js server（随机端口）收头断言——封死「UT 形状断言对 wire 语义盲区」
	// （test-report §9.4 教训：验证脚本必须与生产代码同调用形态）。
	// 经生产 invokeGrpcUnary 发起，与 4 个生产调用点零形态漂移。
	type WireDef = Record<string, {
		path: string;
		requestStream: boolean;
		responseStream: boolean;
		requestSerialize: (o: unknown) => Buffer;
		requestDeserialize: (b: Buffer) => unknown;
		responseSerialize: (o: unknown) => Buffer;
		responseDeserialize: (b: Buffer) => unknown;
	}>;

	function jsonDef(method: string): WireDef {
		return {
			[method]: {
				path: `/tapmedia.v1.MediaService/${method}`,
				requestStream: false,
				responseStream: false,
				requestSerialize: (o: unknown) => Buffer.from(JSON.stringify(o)),
				requestDeserialize: (b: Buffer) => JSON.parse(b.toString("utf8")) as unknown,
				responseSerialize: (o: unknown) => Buffer.from(JSON.stringify(o)),
				responseDeserialize: (b: Buffer) => JSON.parse(b.toString("utf8")) as unknown,
			},
		};
	}

	async function startServer(
		def: WireDef,
		onCall: (metadata: Metadata) => void,
	): Promise<{ server: Server; port: number }> {
		const server = new Server();
		server.addService(def, {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			[Object.keys(def)[0] as string]: (call: any, cb: (e: null, r: object) => void) => {
				onCall(call.metadata as Metadata);
				cb(null, {});
			},
		});
		const port = await new Promise<number>((resolvePort, rejectPort) => {
			server.bindAsync(
				"127.0.0.1:0",
				ServerCredentials.createInsecure(),
				(err: Error | null, p: number) => (err ? rejectPort(err) : resolvePort(p)),
			);
		});
		return { server, port };
	}

	async function shutdown(server: Server): Promise<void> {
		await new Promise((resolve) => server.tryShutdown(() => resolve(undefined)));
	}

	it("delivers x-request-id over the wire with the production positional form", async () => {
		const def = jsonDef("ProbeMedia");
		let seenId: string | undefined;
		const { server, port } = await startServer(def, (metadata) => {
			seenId = metadata.get("x-request-id")[0] as string | undefined;
		});
		try {
			const Ctor = makeClientConstructor(def, "WireTestMediaService");
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const wireClient = new (Ctor as any)(`127.0.0.1:${port}`, credentials.createInsecure());
			await new Promise<void>((resolveCall, rejectCall) => {
				invokeGrpcUnary(
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					wireClient.ProbeMedia as any,
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					wireClient as any,
					{ source: { url: "https://example.com/x.mp4" } },
					new Date(Date.now() + 5000),
					"wire-needle-positional",
					(err) => (err ? rejectCall(err) : resolveCall()),
				);
			});
			expect(seenId).toBe("wire-needle-positional");
		} finally {
			await shutdown(server);
		}
	});

	it("sends no x-request-id on the wire when there is no id (M-4, three-arg form)", async () => {
		const def = jsonDef("ExtractPoster");
		let seenId: string | undefined;
		let seenCount = -1;
		const { server, port } = await startServer(def, (metadata) => {
			seenId = metadata.get("x-request-id")[0] as string | undefined;
			seenCount = metadata.get("x-request-id").length;
		});
		try {
			const Ctor = makeClientConstructor(def, "WireTestMediaService");
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const wireClient = new (Ctor as any)(`127.0.0.1:${port}`, credentials.createInsecure());
			await new Promise<void>((resolveCall, rejectCall) => {
				invokeGrpcUnary(
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					wireClient.ExtractPoster as any,
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					wireClient as any,
					{ video: { r2Key: "gen/x.mp4" }, userId: "u" },
					new Date(Date.now() + 5000),
					undefined,
					(err) => (err ? rejectCall(err) : resolveCall()),
				);
			});
			expect(seenId).toBeUndefined();
			expect(seenCount).toBe(0);
		} finally {
			await shutdown(server);
		}
	});
});

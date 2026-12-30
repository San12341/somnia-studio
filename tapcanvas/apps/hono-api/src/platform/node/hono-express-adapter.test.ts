import { Agent, createServer, request as httpRequest, type Server } from "node:http";
import { Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountHonoToExpress } from "./hono-express-adapter";

type TestRequest = {
	headers: Record<string, string>;
	method: string;
	url: string;
};

type TestResponse = {
	statusCode: number;
	headersSent: boolean;
	writableEnded: boolean;
	headerCalls: number;
	setHeader: (name: string, value: string | string[]) => void;
	end: (chunk?: string) => void;
	on: (
		event: "error" | "close" | "finish",
		listener: (error?: Error) => void,
	) => void;
};

// GET 请求不进 body pipe；用 EventEmitter 模拟 IncomingMessage 的
// once/removeListener/emit。注意：手动 emit 的 'close' 与真实
// IncomingMessage 的自动语义不同（DEF-2 教训），真实语义用例见下方
// real-server describe，mock 用例仅覆盖监听/dispose 逻辑本身。
class FakeExpressRequest {
	headers: Record<string, string>;
	method: string;
	url: string;
	private listeners = new Map<string, Set<() => void>>();

	constructor(headers: Record<string, string> = { host: "localhost" }, method = "GET", url = "/__probe") {
		this.headers = headers;
		this.method = method;
		this.url = url;
	}

	once(event: string, listener: () => void): void {
		const set = this.listeners.get(event) ?? new Set();
		set.add(listener);
		this.listeners.set(event, set);
	}

	removeListener(event: string, listener: () => void): void {
		this.listeners.get(event)?.delete(listener);
	}

	// 模拟一次性事件：emit 后清空该事件全部监听器（对齐 once 语义）。
	emit(event: string): void {
		const set = this.listeners.get(event);
		this.listeners.delete(event);
		set?.forEach((listener) => listener());
	}
}

// 真实 Writable 以支撑 writeResponseToExpress 的 pipe 路径：自带
// writableFinished / once / autoDestroy 后的 'close'，与真实
// ServerResponse 的完成语义一致。
class FakeExpressResponse extends Writable {
	statusCode = 0;
	headersSent = false;

	setHeader(): void {
		this.headersSent = true;
	}

	override end(chunk?: string): this {
		return super.end(chunk);
	}

	override _write(
		_chunk: unknown,
		_encoding: string,
		callback: (error?: Error | null) => void,
	): void {
		callback();
	}
}

describe("mountHonoToExpress", () => {
	it("does not attempt a second response after headers were already sent", async () => {
		let handler:
			| ((req: TestRequest, res: TestResponse) => Promise<void>)
			| undefined;
		const expressApp = {
			use(next: (req: TestRequest, res: TestResponse) => Promise<void>) {
				handler = next;
			},
		};
		const honoApp = {
			fetch: () =>
				new Response(JSON.stringify({ success: true }), {
					status: 200,
					headers: {
						"x-first-header": "ok",
						"content-type": "application/json; charset=utf-8",
					},
				}),
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

		mountHonoToExpress(expressApp, honoApp, {});

		const res: TestResponse = {
			statusCode: 0,
			headersSent: false,
			writableEnded: false,
			headerCalls: 0,
			setHeader() {
				this.headerCalls += 1;
				if (this.headerCalls === 1) {
					this.headersSent = true;
					return;
				}
				throw new Error("Cannot set headers after they are sent to the client");
			},
			end() {
				this.writableEnded = true;
			},
			on() {
				return;
			},
		};

		await handler?.(
			{
				headers: { host: "localhost" },
				method: "GET",
				url: "/auth/login",
			},
			res,
		);

		expect(res.headerCalls).toBe(2);
		expect(errorSpy).toHaveBeenCalledWith(
			"[api] response failed after headers sent",
			expect.any(Error),
		);

		errorSpy.mockRestore();
	});
});

// EXP-92 DEF-1/DEF-2：断连信号判据。req 'aborted' 无条件 abort；
// res 'close' 仅在 writableFinished !== true（响应未写完连接就断了）时 abort；
// req 'close' 不监听（Node ≥16 语义是消息消费完成，body 读完即触发）。
describe("client disconnect propagation (mock semantics)", () => {
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

	function setupHonoWithGate() {
		const abortEvents: string[] = [];
		let observedSignal: AbortSignal | undefined;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const app = new Hono();
		// 与 requestTrace 相同的 onAbort 注册模式。
		app.use(async (c, next) => {
			observedSignal = c.req.raw.signal as AbortSignal | undefined;
			observedSignal?.addEventListener(
				"abort",
				() => {
					abortEvents.push("onAbort");
				},
				{ once: true },
			);
			await next();
		});
		app.get("/__probe", async (c) => {
			await gate;
			return c.json({ ok: true });
		});

		return { app, abortEvents, observedSignalRef: () => observedSignal, release };
	}

	function captureHandler() {
		let handler:
			| ((req: FakeExpressRequest, res: FakeExpressResponse) => Promise<void>)
			| undefined;
		const expressApp = {
			use(next: (req: FakeExpressRequest, res: FakeExpressResponse) => Promise<void>) {
				handler = next;
			},
		};
		return {
			expressApp,
			invoke: (req: FakeExpressRequest, res: FakeExpressResponse) => handler!(req, res),
		};
	}

	it("aborts the request signal when the connection closes before the response completes (res close, writableFinished=false)", async () => {
		const { expressApp, invoke } = captureHandler();
		const { app, abortEvents, observedSignalRef, release } = setupHonoWithGate();

		mountHonoToExpress(expressApp, app, {});

		const req = new FakeExpressRequest();
		const res = new FakeExpressResponse();
		const pending = invoke(req, res);

		await flush();
		expect(abortEvents).toEqual([]);
		expect(res.writableFinished).toBe(false);

		// 客户端在处理中断开连接：ServerResponse 触发 'close' 且响应未写完。
		res.emit("close");

		expect(observedSignalRef()?.aborted).toBe(true);
		expect(abortEvents).toEqual(["onAbort"]);

		release();
		await pending;
	});

	it("aborts the request signal on the req 'aborted' event mid-request", async () => {
		const { expressApp, invoke } = captureHandler();
		const { app, abortEvents, observedSignalRef, release } = setupHonoWithGate();

		mountHonoToExpress(expressApp, app, {});

		const req = new FakeExpressRequest();
		const res = new FakeExpressResponse();
		const pending = invoke(req, res);

		await flush();

		req.emit("aborted");

		expect(observedSignalRef()?.aborted).toBe(true);
		expect(abortEvents).toEqual(["onAbort"]);

		release();
		await pending;
	});

	it("does not abort when the response completes normally (DEF-2 regression: body-consumed write must not be flagged)", async () => {
		const { expressApp, invoke } = captureHandler();
		const abortEvents: string[] = [];
		let observedSignal: AbortSignal | undefined;

		const app = new Hono();
		app.use(async (c, next) => {
			observedSignal = c.req.raw.signal as AbortSignal | undefined;
			observedSignal?.addEventListener(
				"abort",
				() => {
					abortEvents.push("onAbort");
				},
				{ once: true },
			);
			await next();
		});
		app.get("/__probe", (c) => c.json({ ok: true }));

		mountHonoToExpress(expressApp, app, {});

		const req = new FakeExpressRequest();
		const res = new FakeExpressResponse();
		await invoke(req, res);

		expect(res.statusCode).toBe(200);
		expect(observedSignal?.aborted).toBe(false);

		// 响应写回完成后连接收尾（keep-alive 断开 / req 'close' 的消息完成语义）
		// 都不得记成中断。
		req.emit("close");
		req.emit("aborted");
		res.emit("close");

		expect(observedSignal?.aborted).toBe(false);
		expect(abortEvents).toEqual([]);
	});

	it("does not abort when the handler fails before any response and the connection then closes", async () => {
		const { expressApp, invoke } = captureHandler();
		let capturedSignal: AbortSignal | undefined;
		const honoApp = {
			fetch: (request: Request) => {
				capturedSignal = request.signal;
				return Promise.reject(new Error("boom"));
			},
		};

		mountHonoToExpress(expressApp, honoApp, {});

		const req = new FakeExpressRequest();
		const res = new FakeExpressResponse();
		await invoke(req, res);

		expect(res.statusCode).toBe(500);

		// 处理失败后的连接收尾不是客户端中断，signal 不得 abort。
		res.emit("close");
		req.emit("aborted");
		expect(capturedSignal?.aborted).toBe(false);
	});
});

// 语义保真用例（DEF-2 回归主依据）：真实 node:http server + 真实客户端，
// IncomingMessage/ServerResponse 的自动事件语义（mock 手动 emit 无法暴露
// 「body 消费完成后 req 'close' 自动触发」这类真实行为）。
describe("client disconnect propagation (real server semantics)", () => {
	const waitUntil = async (cond: () => boolean, timeoutMs = 3000): Promise<void> => {
		const start = Date.now();
		while (!cond()) {
			if (Date.now() - start > timeoutMs) {
				throw new Error("condition not met within timeout");
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};

	function listen(server: Server): Promise<number> {
		return new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () =>
				resolve((server.address() as AddressInfo).port),
			);
		});
	}

	function closeServer(server: Server): Promise<void> {
		return new Promise((resolve) => server.close(() => resolve()));
	}

	function performRequest(
		port: number,
		options: { method: string; path: string; payload?: unknown; agent?: Agent },
	): Promise<{ status: number; body: string }> {
		return new Promise((resolve, reject) => {
			const req = httpRequest(
				{
					host: "127.0.0.1",
					port,
					path: options.path,
					method: options.method,
					headers: options.payload
						? { "content-type": "application/json" }
						: undefined,
					agent: options.agent,
				},
				(res) => {
					let data = "";
					res.on("data", (chunk: Buffer) => {
						data += chunk.toString();
					});
					res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
				},
			);
			req.on("error", reject);
			req.end(options.payload === undefined ? undefined : JSON.stringify(options.payload));
		});
	}

	// body 消费型 POST 路由（DEF-2 复现条件）+ 可选挂起门。
	function buildProbeApp(options: { hang?: boolean } = {}) {
		const abortEvents: string[] = [];
		let observedSignal: AbortSignal | undefined;
		let enteredResolve!: () => void;
		const entered = new Promise<void>((resolve) => {
			enteredResolve = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const app = new Hono();
		// 与 requestTrace 相同的 onAbort 注册模式。
		app.use(async (c, next) => {
			observedSignal = c.req.raw.signal as AbortSignal | undefined;
			observedSignal?.addEventListener(
				"abort",
				() => {
					abortEvents.push("onAbort");
				},
				{ once: true },
			);
			await next();
		});
		app.post("/echo", async (c) => {
			const body = await c.req.json();
			return c.json({ got: body });
		});
		app.post("/hang", async (c) => {
			await c.req.json();
			enteredResolve();
			if (options.hang) {
				await gate;
			}
			return c.json({ ok: true });
		});
		app.get("/ping", (c) => c.json({ pong: true }));

		return {
			app,
			abortEvents,
			signalRef: () => observedSignal,
			entered,
			release,
		};
	}

	async function startMountedServer(app: Hono): Promise<{ server: Server; port: number }> {
		let serverHandler:
			| ((req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>)
			| undefined;
		const expressApp = {
			use(next: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>) {
				serverHandler = next;
			},
		};
		mountHonoToExpress(expressApp, app, {});
		const server = createServer((req, res) => {
			void serverHandler?.(req, res);
		});
		const port = await listen(server);
		return { server, port };
	}

	it("normal completed POST requests with consumed bodies are never flagged as aborted (DEF-2: >=3 samples, 0 mislabels)", async () => {
		const { app, abortEvents, signalRef } = buildProbeApp();
		const { server, port } = await startMountedServer(app);

		try {
			for (let i = 0; i < 3; i += 1) {
				const result = await performRequest(port, {
					method: "POST",
					path: "/echo",
					payload: { seq: i },
				});
				expect(result.status).toBe(200);
				expect(JSON.parse(result.body)).toEqual({ got: { seq: i } });
			}
			// GET 对照组。
			const ping = await performRequest(port, { method: "GET", path: "/ping" });
			expect(ping.status).toBe(200);

			expect(abortEvents).toEqual([]);
			expect(signalRef()?.aborted).toBe(false);
		} finally {
			await closeServer(server);
		}
	}, 15000);

	it("aborts when the real client destroys the connection mid-request", async () => {
		const { app, abortEvents, signalRef, entered, release } = buildProbeApp({ hang: true });
		const { server, port } = await startMountedServer(app);

		try {
			const clientReq = httpRequest(
				{
					host: "127.0.0.1",
					port,
					path: "/hang",
					method: "POST",
					headers: { "content-type": "application/json" },
				},
				() => undefined,
			);
			clientReq.on("error", () => undefined); // destroy 产生的客户端侧错误无需处理
			clientReq.end(JSON.stringify({ big: true }));

			// 等服务端消费完 body 并进入挂起，再掐断连接（对准「处理中断连」）。
			await entered;
			clientReq.destroy();

			await waitUntil(() => abortEvents.length === 1);
			expect(signalRef()?.aborted).toBe(true);
			expect(abortEvents).toEqual(["onAbort"]);

			release();
		} finally {
			await closeServer(server);
		}
	}, 15000);

	it("keep-alive connection reuse across requests never aborts the signal", async () => {
		const { app, abortEvents, signalRef } = buildProbeApp();
		const { server, port } = await startMountedServer(app);
		const agent = new Agent({ keepAlive: true });

		try {
			const first = await performRequest(port, { method: "POST", path: "/echo", payload: { n: 1 }, agent });
			const second = await performRequest(port, { method: "POST", path: "/echo", payload: { n: 2 }, agent });

			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
			expect(abortEvents).toEqual([]);
			expect(signalRef()?.aborted).toBe(false);

			// 复用连接被客户端侧销毁（两响应均已完成）——不得误判。
			agent.destroy();
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(abortEvents).toEqual([]);
		} finally {
			await closeServer(server);
		}
	}, 15000);
});

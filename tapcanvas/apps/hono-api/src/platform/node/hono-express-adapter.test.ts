import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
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

// GET 请求不进 body pipe，用 EventEmitter 直接模拟 IncomingMessage 的
// once/removeListener/emit 断连事件。
class FakeExpressRequest extends EventEmitter {
	headers: Record<string, string>;
	method: string;
	url: string;

	constructor(headers: Record<string, string> = { host: "localhost" }, method = "GET", url = "/__probe") {
		super();
		this.headers = headers;
		this.method = method;
		this.url = url;
	}
}

// 真实 Writable 以支撑 writeResponseToExpress 的 pipe 路径（end 后自动 finish）。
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

// EXP-92 DEF-1：buildRequestFromExpress 必须把 Express req 的断连事件接入
// AbortController，使 c.req.raw.signal 在真实客户端中断时 abort，
// requestTrace 的 onAbort 链路（OBS 中断维度）因此才能生效。
describe("client disconnect propagation", () => {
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

	it("aborts the request signal and fires onAbort when the client disconnects mid-request (close)", async () => {
		const { expressApp, invoke } = captureHandler();
		const { app, abortEvents, observedSignalRef, release } = setupHonoWithGate();

		mountHonoToExpress(expressApp, app, {});

		const req = new FakeExpressRequest();
		const res = new FakeExpressResponse();
		const pending = invoke(req, res);

		await flush();
		expect(abortEvents).toEqual([]);

		// 客户端在处理中断开连接：IncomingMessage 触发 'close'（响应未完成）。
		req.emit("close");

		expect(observedSignalRef()?.aborted).toBe(true);
		expect(abortEvents).toEqual(["onAbort"]);

		release();
		await pending;
	});

	it("aborts the request signal on the 'aborted' event mid-request", async () => {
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

	it("does not abort the signal after the response completes normally", async () => {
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

		// 响应写回完成后连接才收尾（keep-alive 断开）——不得记成中断。
		req.emit("close");
		req.emit("aborted");

		expect(observedSignal?.aborted).toBe(false);
		expect(abortEvents).toEqual([]);
	});

	it("does not abort on connection close when the handler fails before any response", async () => {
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
		req.emit("close");
		expect(capturedSignal?.aborted).toBe(false);
	});
});

import { Readable } from "node:stream";

type HonoLike = {
	fetch: (req: Request, env?: unknown, ctx?: unknown) => Promise<Response> | Response;
};

type ExpressLikeRequest = {
	headers?: Record<string, string | string[] | undefined>;
	protocol?: string;
	originalUrl?: string;
	url?: string;
	method?: string;
	once?: (event: string, listener: () => void) => void;
	removeListener?: (event: string, listener: () => void) => void;
};

type ExpressLikeResponse = {
	statusCode: number;
	headersSent?: boolean;
	writableEnded?: boolean;
	setHeader: (name: string, value: string | string[]) => void;
	end: (chunk?: string) => void;
	on: (
		event: "error" | "close" | "finish",
		listener: (error?: Error) => void,
	) => void;
};

function hasResponseStarted(res: ExpressLikeResponse): boolean {
	return Boolean(res.headersSent || res.writableEnded);
}

type ClientDisconnectGuard = {
	signal: AbortSignal;
	markResponseCompleted: () => void;
	dispose: () => void;
};

// EXP-92 DEF-1 修复：把 Express req 的断连事件接入 AbortController，使
// c.req.raw.signal 在真实客户端中断时 abort（requestTrace 的 onAbort /
// OBS 中断维度依赖该信号）。仅「响应写完之前」的断连视为中断：req 的
// 'aborted' 事件无条件 abort；'close' 在响应完成后也会触发（连接正常收尾），
// 用完成标志区分，避免把正常请求记成中断。
function createClientDisconnectGuard(req: ExpressLikeRequest): ClientDisconnectGuard {
	const controller = new AbortController();
	let responseCompleted = false;

	const onAborted = () => {
		controller.abort();
	};
	const onClose = () => {
		if (!responseCompleted) controller.abort();
	};

	req.once?.("aborted", onAborted);
	req.once?.("close", onClose);

	return {
		signal: controller.signal,
		markResponseCompleted() {
			responseCompleted = true;
		},
		dispose() {
			req.removeListener?.("aborted", onAborted);
			req.removeListener?.("close", onClose);
		},
	};
}

function buildRequestFromExpress(req: ExpressLikeRequest, signal?: AbortSignal): Request {
	const host = String(req.headers?.host || "localhost");
	const proto = String(req.protocol || "http");
	const url = new URL(String(req.originalUrl || req.url || "/"), `${proto}://${host}`);

	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers || {})) {
		if (typeof value === "undefined") continue;
		if (Array.isArray(value)) {
			value.forEach((v) => headers.append(key, String(v)));
			continue;
		}
		headers.set(key, String(value));
	}

	const method = String(req.method || "GET").toUpperCase();
	const hasBody = !(method === "GET" || method === "HEAD");
	const body = hasBody ? Readable.toWeb(req as never) : undefined;

	return new Request(url, {
		method,
		headers,
		body,
		signal,
		// Required by Node fetch when the body is a stream.
		...(hasBody ? { duplex: "half" as any } : {}),
	});
}

async function writeResponseToExpress(
	res: ExpressLikeResponse,
	response: Response,
	onResponseCompleted?: () => void,
): Promise<void> {
	res.statusCode = response.status;

	const setCookies =
		typeof (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie ===
		"function"
			? (
					response.headers as Headers & {
						getSetCookie: () => string[];
					}
				).getSetCookie()
			: [];
	if (Array.isArray(setCookies) && setCookies.length) {
		res.setHeader("Set-Cookie", setCookies);
	}

	response.headers.forEach((value, key) => {
		if (key.toLowerCase() === "set-cookie") return;
		res.setHeader(key, value);
	});

	if (!response.body) {
		res.end();
		onResponseCompleted?.();
		return;
	}

	const nodeStream = Readable.fromWeb(response.body as never);
	await new Promise<void>((resolve, reject) => {
		nodeStream.on("error", reject);
		res.on("error", reject);
		res.on("close", resolve);
		res.on("finish", resolve);
		nodeStream.pipe(res);
	});
	onResponseCompleted?.();
}

export function mountHonoToExpress(
	expressApp: { use: (handler: (req: ExpressLikeRequest, res: ExpressLikeResponse) => Promise<void>) => void },
	honoApp: HonoLike,
	env: unknown,
): void {
	// Delegate everything to Hono (keep existing routes/OpenAPI/docs intact).
	expressApp.use(async (req: ExpressLikeRequest, res: ExpressLikeResponse) => {
		const disconnect = createClientDisconnectGuard(req);
		try {
			const request = buildRequestFromExpress(req, disconnect.signal);
			const ctx = {
				waitUntil: (p: Promise<unknown>) => {
					p.catch((err) => {
						// eslint-disable-next-line no-console
						console.warn("[api] waitUntil rejected", err);
					});
				},
			};
			const response = await honoApp.fetch(request, env, ctx);
			await writeResponseToExpress(res, response, () => {
				disconnect.markResponseCompleted();
				// 响应已完整写回：注销断连监听，避免 keep-alive 连接后续关闭被误判为中断。
				disconnect.dispose();
			});
		} catch (err) {
			// If headers/body were already started, the original error must be logged,
			// but we must not try to send a second response.
			if (hasResponseStarted(res)) {
				// eslint-disable-next-line no-console
				console.error("[api] response failed after headers sent", err);
				return;
			}
			res.statusCode = 500;
			res.setHeader("Content-Type", "application/json; charset=utf-8");
			res.end(
				JSON.stringify({
					error: "internal_error",
					message: err instanceof Error ? err.message : String(err),
				}),
			);
		} finally {
			disconnect.dispose();
		}
	});
}

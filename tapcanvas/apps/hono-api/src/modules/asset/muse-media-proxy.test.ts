import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AppEnv, WorkerEnv } from "../../types";
import { assetRouter } from "./asset.routes";
import { buildMuseMediaProxyUrl, isMuseMediaProxyUrl, resolveMusePoolClientMediaUrl } from "./muse-media-proxy";

const env = {
	DB: {} as WorkerEnv["DB"],
	JWT_SECRET: "media-proxy-test",
	MUSE2API_BASE_URL: "http://muse.internal:18610",
	MUSE2API_API_KEY: "fixture-muse-secret-key",
	LOCAL_ASSET_PUBLIC_BASE_URL: "http://127.0.0.1:8788/assets/local",
} as WorkerEnv;

function createApp() {
	const app = new Hono<AppEnv>();
	app.route("/assets", assetRouter);
	return app;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("Muse 媒体同源代理", () => {
	it("未配置对象存储时把号池媒体地址改写为同源代理；配置对象存储后保留上游地址", () => {
		const context = { env, req: { header: () => undefined, url: "http://127.0.0.1:8788/assets" } } as never;
		expect(buildMuseMediaProxyUrl(context, "http://muse.internal:18610/v1/media/abc123.png"))
			.toBe("http://127.0.0.1:8788/assets/muse/abc123.png");
		expect(buildMuseMediaProxyUrl(context, "http://muse.internal:18610/v1/media/abc123.mp4/thumbnail"))
			.toBe("http://127.0.0.1:8788/assets/muse/abc123.mp4/thumbnail");		expect(buildMuseMediaProxyUrl(context, "https://cdn.example.com/other.png")).toBeNull();
		expect(isMuseMediaProxyUrl(context, "http://127.0.0.1:8788/assets/muse/abc123.png")).toBe(true);
		expect(resolveMusePoolClientMediaUrl(context, "http://muse.internal:18610/v1/media/abc123.png"))
			.toBe("http://127.0.0.1:8788/assets/muse/abc123.png");
		const storageContext = { env: { ...env, OBJECT_STORAGE_PROVIDER: "tos", TOS_ACCESS_KEY_ID: "a", TOS_SECRET_ACCESS_KEY: "b", TOS_ENDPOINT_URL: "https://tos-s3-cn-guangzhou.volces.com", TOS_REGION: "cn-guangzhou", TOS_BUCKET: "bucket", TOS_PUBLIC_BASE_URL: "https://cdn.example.com" }, req: { header: () => undefined } } as never;
		expect(resolveMusePoolClientMediaUrl(storageContext, "http://muse.internal:18610/v1/media/abc123.png"))
			.toBe("http://muse.internal:18610/v1/media/abc123.png");
	});

	it("流式代理号池媒体，支持 Range 与 ?download=1，且不向前端暴露号池密钥", async () => {
		const upstreamFetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
			status: 206,
			headers: {
				"content-type": "video/mp4",
				"content-length": "3",
				"content-range": "bytes 0-2/10",
				"accept-ranges": "bytes",
				"cache-control": "private, max-age=60",
			},
		}));
		vi.stubGlobal("fetch", upstreamFetch);
		const response = await createApp().request(
			"http://127.0.0.1:8788/assets/muse/clip123.mp4?download=1",
			{ headers: { range: "bytes=0-2" } },
			env,
		);
		expect(response.status).toBe(206);
		expect(response.headers.get("content-type")).toBe("video/mp4");
		expect(response.headers.get("content-range")).toBe("bytes 0-2/10");
		expect(response.headers.get("content-disposition")).toBe('attachment; filename="clip123.mp4"');
		expect(response.headers.get("access-control-allow-origin")).toBe("*");
		expect(response.headers.get("authorization")).toBeNull();
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
		const [url, init] = upstreamFetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(String(url)).toBe("http://muse.internal:18610/v1/media/clip123.mp4");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer fixture-muse-secret-key");
		expect((init.headers as Record<string, string>).Range).toBe("bytes=0-2");
	});

	it("转发视频缩略图请求并拒绝非法媒体路径", async () => {
		const upstreamFetch = vi.fn(async () => new Response(new Uint8Array([9]), {
			status: 200,
			headers: { "content-type": "image/jpeg" },
		}));
		vi.stubGlobal("fetch", upstreamFetch);
		const app = createApp();
		const thumbnail = await app.request("http://127.0.0.1:8788/assets/muse/clip123.mp4/thumbnail", {}, env);
		expect(thumbnail.status).toBe(200);
		expect(String((upstreamFetch.mock.calls[0] as unknown as [string])[0])).toBe("http://muse.internal:18610/v1/media/clip123.mp4/thumbnail");
		upstreamFetch.mockClear();
		const traversal = await app.request("http://127.0.0.1:8788/assets/muse/..%2Fsecret.png", {}, env);
		expect(traversal.status).toBe(400);
		const badSuffix = await app.request("http://127.0.0.1:8788/assets/muse/clip123.mp4/raw", {}, env);
		expect(badSuffix.status).toBe(400);
		expect(upstreamFetch).not.toHaveBeenCalled();
	});

	it("号池未配置时返回 503，且不抛出异常", async () => {
		const response = await createApp().request(
			"http://127.0.0.1:8788/assets/muse/clip123.mp4",
			{},
			{ ...env, MUSE2API_API_KEY: "" } as WorkerEnv,
		);
		expect(response.status).toBe(503);
	});
});

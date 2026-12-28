import type { AppContext } from "../../types";
import { resolvePublicAssetBaseUrl } from "./asset.publicBase";
import { resolveObjectStorageConfig } from "./rustfs.client";

const MUSE_PROXY_PATH_PREFIX = "/assets/muse";
const MUSE_MEDIA_PATH_PATTERN = /^\/v1\/media\/([A-Za-z0-9][A-Za-z0-9._-]{0,200})(\/thumbnail)?$/;

export function parseMuseMediaUpstreamPath(url: string): { name: string; thumbnail: boolean } | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	const match = MUSE_MEDIA_PATH_PATTERN.exec(parsed.pathname);
	if (!match) return null;
	const name = match[1] || "";
	if (!name || name.includes("..")) return null;
	return { name, thumbnail: Boolean(match[2]) };
}

/** 同源媒体代理前缀：沿用本地资产公开前缀的源站，路径换成 /assets/muse。 */
export function resolveMuseMediaProxyBaseUrl(c: Pick<AppContext, "env" | "req">): string {
	const publicBase = resolvePublicAssetBaseUrl(c).trim().replace(/\/+$/, "");
	if (!publicBase) return "";
	try {
		const url = new URL(publicBase);
		const basePath = url.pathname.replace(/\/assets\/local$/, "");
		url.pathname = `${basePath.replace(/\/+$/, "")}${MUSE_PROXY_PATH_PREFIX}`;
		url.search = "";
		url.hash = "";
		return url.toString().replace(/\/+$/, "");
	} catch {
		return "";
	}
}

export function buildMuseMediaProxyUrl(
	c: Pick<AppContext, "env" | "req">,
	upstreamUrl: string,
	options?: { thumbnail?: boolean },
): string | null {
	const media = parseMuseMediaUpstreamPath(upstreamUrl);
	if (!media) return null;
	const base = resolveMuseMediaProxyBaseUrl(c);
	const suffix = options?.thumbnail || media.thumbnail ? "/thumbnail" : "";
	const relativePath = `/${encodeURIComponent(media.name)}${suffix}`;
	return base ? `${base}${relativePath}` : `${MUSE_PROXY_PATH_PREFIX}${relativePath}`;
}

export function isMuseMediaProxyUrl(c: Pick<AppContext, "env" | "req">, url: string): boolean {
	const trimmed = (url || "").trim();
	if (!trimmed) return false;
	const base = resolveMuseMediaProxyBaseUrl(c);
	if (base && (trimmed === base || trimmed.startsWith(`${base}/`))) return true;
	try {
		const parsed = new URL(trimmed, "http://placeholder.invalid");
		return parsed.pathname === MUSE_PROXY_PATH_PREFIX || parsed.pathname.startsWith(`${MUSE_PROXY_PATH_PREFIX}/`);
	} catch {
		return false;
	}
}

/** 由已生成的代理地址推导号池缩略图代理地址；仅处理绝对地址。 */
export function museProxyThumbnailUrl(proxyUrl: string): string | null {
	if (!/^https?:\/\//i.test(proxyUrl)) return null;
	try {
		const url = new URL(proxyUrl);
		if (!url.pathname.startsWith(`${MUSE_PROXY_PATH_PREFIX}/`)) return null;
		if (url.pathname.endsWith("/thumbnail")) return url.toString();
		url.pathname = `${url.pathname.replace(/\/+$/, "")}/thumbnail`;
		return url.toString();
	} catch {
		return null;
	}
}

/** 未配置对象存储时，号池媒体改走 hono-api 同源代理；其余情况保留上游地址交给既有托管链路。 */
export function resolveMusePoolClientMediaUrl(
	c: Pick<AppContext, "env" | "req">,
	upstreamUrl: string,
): string {
	if (resolveObjectStorageConfig(c.env)) return upstreamUrl;
	return buildMuseMediaProxyUrl(c, upstreamUrl) ?? upstreamUrl;
}

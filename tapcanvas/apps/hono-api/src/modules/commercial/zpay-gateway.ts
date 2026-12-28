import https from "node:https";
import { lookup } from "node:dns/promises";
import { randomBytes } from "node:crypto";
import type { Fields } from "./zpay-protocol";

export type GatewayResult = { outcome: "RESPONSE"; data: Record<string, unknown> } | { outcome: "UNKNOWN"; safeCode: "NETWORK" | "INVALID_RESPONSE" | "HTTP_ERROR" };
export interface PaymentGateway { mapi(fields: Fields): Promise<GatewayResult>; query(pid: string, key: string, id: { out_trade_no?: string; trade_no?: string }): Promise<GatewayResult>; refund(pid: string, key: string, tradeNo: string, money: string): Promise<GatewayResult>; }
export function publicV4(address: string): boolean {
	const [a, b] = address.split(".").map(Number);
	return /^\d+\.\d+\.\d+\.\d+$/.test(address) && ![0, 10, 127, 169, 192].includes(a) && !(a === 172 && b >= 16 && b <= 31) && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && [18, 19].includes(b)) && a < 224;
}
/** 专用客户端不进入 HTTP debug、APM 属性装配或通用异常包装器；部署侧仍须关闭出口 query 采集。 */
export class ZpayGateway implements PaymentGateway {
	private async request(path: string, method: "GET" | "POST", body?: string, contentType?: string): Promise<GatewayResult> {
		try {
			const addresses = await lookup("zpayz.cn", { family: 4, all: true });
			if (!addresses.length || addresses.some(a => !publicV4(a.address))) return { outcome: "UNKNOWN", safeCode: "NETWORK" };
			return await new Promise<GatewayResult>(resolve => {
				const req = https.request({ hostname: addresses[0].address, servername: "zpayz.cn", port: 443, method, path, agent: false, headers: { Host: "zpayz.cn", "User-Agent": "SomniaStudio/1.0", Accept: "application/json", ...(body ? { "Content-Type": contentType!, "Content-Length": Buffer.byteLength(body) } : {}) } }, res => {
					if (res.statusCode !== 200) { res.resume(); resolve({ outcome: "UNKNOWN", safeCode: "HTTP_ERROR" }); return; }
					let text = "";
					res.setEncoding("utf8");
					res.on("data", (chunk: string) => { text += chunk; if (text.length > 65536) req.destroy(); });
					res.on("error", () => resolve({ outcome: "UNKNOWN", safeCode: "NETWORK" }));
					res.on("end", () => {
						try { const data: unknown = JSON.parse(text); resolve(data && typeof data === "object" && !Array.isArray(data) ? { outcome: "RESPONSE", data: data as Record<string, unknown> } : { outcome: "UNKNOWN", safeCode: "INVALID_RESPONSE" }); } catch { resolve({ outcome: "UNKNOWN", safeCode: "INVALID_RESPONSE" }); }
					});
				});
				const deadline = setTimeout(() => req.destroy(), 5000);
				req.on("close", () => clearTimeout(deadline));
				req.on("error", () => resolve({ outcome: "UNKNOWN", safeCode: "NETWORK" }));
				req.end(body);
			});
		} catch { return { outcome: "UNKNOWN", safeCode: "NETWORK" }; }
	}
	mapi(fields: Fields) {
		const boundary = `somnia${randomBytes(16).toString("hex")}`;
		const body = Object.entries(fields).map(([key, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join("") + `--${boundary}--\r\n`;
		return this.request("/mapi.php", "POST", body, `multipart/form-data; boundary=${boundary}`);
	}
	query(pid: string, key: string, id: { out_trade_no?: string; trade_no?: string }) {
		return this.request(`/api.php?${new URLSearchParams({ act: "order", pid, key, ...id })}`, "GET");
	}
	refund(pid: string, key: string, tradeNo: string, money: string) {
		return this.request("/api.php?act=refund", "POST", new URLSearchParams({ pid, key, trade_no: tradeNo, money }).toString(), "application/x-www-form-urlencoded");
	}
}

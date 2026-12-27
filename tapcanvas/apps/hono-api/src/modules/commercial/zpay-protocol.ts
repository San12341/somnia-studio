import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { fail } from "./security";

export type Fields = Record<string, string>;
export function signature(fields: Fields, key: string): string {
	const raw = Object.keys(fields).filter(k => k !== "sign" && k !== "sign_type" && fields[k] !== "").sort().map(k => `${k}=${fields[k]}`).join("&");
	return createHash("md5").update(raw + key, "utf8").digest("hex");
}
export function verifySignature(fields: Fields, key: string): boolean {
	if (!/^[0-9a-f]{32}$/.test(fields.sign || "") || (fields.sign_type !== undefined && fields.sign_type !== "MD5")) return false;
	return timingSafeEqual(Buffer.from(fields.sign, "hex"), Buffer.from(signature(fields, key), "hex"));
}
export function parseNotify(raw: string): Fields {
	if (!raw || raw.length > 8192) fail("NOTIFY_INVALID", "通知格式无效");
	const fields: Fields = Object.create(null) as Fields;
	for (const pair of raw.split("&")) {
		if (!pair || !pair.includes("=")) fail("NOTIFY_INVALID", "通知格式无效");
		const index = pair.indexOf("="); let name: string; let value: string;
		try { name = decodeURIComponent(pair.slice(0, index).replace(/\+/g, " ")); value = decodeURIComponent(pair.slice(index + 1).replace(/\+/g, " ")); } catch { fail("NOTIFY_ENCODING", "通知编码无效"); }
		if (!/^[A-Za-z0-9_]+$/.test(name) || Object.prototype.hasOwnProperty.call(fields, name) || /[\x00-\x1f\x7f]/.test(value)) fail("NOTIFY_AMBIGUOUS", "通知包含歧义字段");
		fields[name] = value;
	}
	return fields;
}
export function fenToYuan(fen: number): string {
	if (!Number.isSafeInteger(fen) || fen < 1 || fen > 2_147_483_647) fail("AMOUNT_INVALID", "金额无效");
	return `${Math.floor(fen / 100)}.${String(fen % 100).padStart(2, "0")}`;
}
export function yuanToFen(value: string, allowZero = false): number {
	if (typeof value !== "string" || !/^[0-9]+(?:\.[0-9]{1,2})?$/.test(value) || value.length > 16) fail("AMOUNT_INVALID", "金额格式无效");
	const [whole, fraction = ""] = value.split(".");
	const amount = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
	if (amount > 2147483647n || amount < (allowZero ? 0n : 1n)) fail("AMOUNT_INVALID", "金额超出范围");
	return Number(amount);
}
export function outTradeNo(probe = false): string {
	return (probe ? "90" : "10") + Array.from({ length: 26 }, () => String(randomInt(10))).join("");
}
export function providerId(value: unknown): string {
	if (typeof value === "string" && /^[A-Za-z0-9]{1,64}$/.test(value)) return value;
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
	fail("PROVIDER_IDENTIFIER_INVALID", "渠道编号格式或精度无效", 409);
}
export function protocolEnum(value: unknown): 0 | 1 | null { return value === 1 || value === "1" ? 1 : value === 0 || value === "0" ? 0 : null; }
export function safePaymentUrl(value: unknown, origins: string[]): string | null {
	if (typeof value !== "string" || /[\x00-\x20\\]/.test(value)) return null;
	try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password && origins.includes(u.origin) ? value : null; } catch { return null; }
}

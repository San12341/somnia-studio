import { createCipheriv, createDecipheriv, randomBytes, hkdfSync } from "node:crypto";
import { fail } from "./security";

export type KeyEnvironment = Record<string, unknown>;
export type Sealed = { keyId: string; nonce: string; ciphertext: string; tag: string };
export function environment(env: KeyEnvironment): string { return String(env.COMMERCIAL_ENVIRONMENT || "production"); }
function master(env: KeyEnvironment, id: string): Buffer {
	const activeId = String(env.SETTINGS_ENCRYPTION_KEY_ID || "v1");
	let raw = id === activeId ? String(env.SETTINGS_ENCRYPTION_KEY || "") : "";
	if (!raw && env.SETTINGS_DECRYPTION_KEYS) {
		try { raw = (JSON.parse(String(env.SETTINGS_DECRYPTION_KEYS)) as Record<string, string>)[id] || ""; } catch { fail("ENCRYPTION_KEY_INVALID", "部署主密钥配置无效", 503); }
	}
	const bytes = /^[a-fA-F0-9]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
	if (bytes.length !== 32) fail("ENCRYPTION_KEY_MISSING", "缺少部署加密主密钥", 503);
	return bytes;
}
function purposeKey(env: KeyEnvironment, id: string, purpose: string): Buffer {
	return Buffer.from(hkdfSync("sha256", master(env, id), environment(env), `somnia:${purpose}`, 32));
}
export function seal(env: KeyEnvironment, plaintext: string, binding: string, purpose = "settings"): Sealed {
	const keyId = String(env.SETTINGS_ENCRYPTION_KEY_ID || "v1");
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", purposeKey(env, keyId, purpose), nonce);
	cipher.setAAD(Buffer.from(`${environment(env)}:${purpose}:${binding}`));
	const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	return { keyId, nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}
export function unseal(env: KeyEnvironment, data: Sealed, binding: string, purpose = "settings"): string {
	try {
		const decipher = createDecipheriv("aes-256-gcm", purposeKey(env, data.keyId, purpose), Buffer.from(data.nonce, "base64"));
		decipher.setAAD(Buffer.from(`${environment(env)}:${purpose}:${binding}`));
		decipher.setAuthTag(Buffer.from(data.tag, "base64"));
		return Buffer.concat([decipher.update(Buffer.from(data.ciphertext, "base64")), decipher.final()]).toString("utf8");
	} catch { fail("SECRET_UNAVAILABLE", "凭据无法解密，请由部署侧核实", 503); }
}
export function mask(value: string): string { return value.length > 8 ? `****${value.slice(-4)}` : "已配置"; }

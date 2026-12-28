import { describe, expect, it } from "vitest";
import { seal, unseal } from "./secrets";
import { cidList, fixedCallback, validateValues, defaults } from "./settings-schema";

const env = { SETTINGS_ENCRYPTION_KEY: "01".repeat(32), COMMERCIAL_ENVIRONMENT: "test" };
describe("配置加密与校验", () => {
	it("密文绑定环境、字段及版本，标签篡改拒绝", () => {
		const sealed = seal(env, "TEST_ONLY_SECRET", "mail:resend.apiKey:id:1");
		expect(unseal(env, sealed, "mail:resend.apiKey:id:1")).toBe("TEST_ONLY_SECRET");
		expect(() => unseal(env, sealed, "mail:smtp.password:id:1")).toThrow();
		expect(() => unseal({ ...env, COMMERCIAL_ENVIRONMENT: "production" }, sealed, "mail:resend.apiKey:id:1")).toThrow();
		expect(() => unseal(env, { ...sealed, tag: Buffer.alloc(16).toString("base64") }, "mail:resend.apiKey:id:1")).toThrow();
	});
	it("主密钥缺失拒绝加密，轮换后可用保留密钥解密历史", () => {
		expect(() => seal({}, "test", "id")).toThrow();
		const sealed = seal(env, "TEST_ONLY", "id");
		expect(unseal({ ...env, SETTINGS_ENCRYPTION_KEY_ID: "v2", SETTINGS_ENCRYPTION_KEY: "02".repeat(32), SETTINGS_DECRYPTION_KEYS: JSON.stringify({ v1: env.SETTINGS_ENCRYPTION_KEY }) }, sealed, "id")).toBe("TEST_ONLY");
	});
	it("无参固定地址拒绝裸问号、片段、编码和用户信息", () => {
		const good = "https://pay.example.org/api/payments/zpay/notify";
		expect(fixedCallback(good, good)).toBe(good);
		for (const bad of [good + "?", good + "?x=1", good + "#x", good.replace("/api/", "/%61pi/"), good.replace("pay.", "user@pay."), "https://evil.example/notify"]) expect(() => fixedCallback(bad, good)).toThrow();
	});
	it("渠道 ID 按字符串分离、去重并拒绝空段", () => {
		expect(cidList("12, 34,12")).toBe("12,34");
		expect(() => cidList("12,,34")).toThrow();
	});
	it("默认关闭公众支付、注册和邀请，未知字段拒收", () => {
		expect(defaults("payment-zpay").enabled).toBe(false);
		expect(defaults("auth").welcomeCredits).toBe(50);
		expect(defaults("rewards").checkInCredits).toBe(20);
		expect(() => validateValues("site", { arbitraryCommand: "bad" }, {})).toThrow();
	});
});

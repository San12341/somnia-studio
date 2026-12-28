import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AppEnv, WorkerEnv } from "../../types";

const state = vi.hoisted(() => ({
	settings: {} as Record<string, { version: number; values: Record<string, unknown>; refs: Record<string, string> }>,
	effectiveMany: vi.fn(),
	secret: vi.fn(async () => "published-secret"),
}));

vi.mock("./settings.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./settings.service")>();
	return { ...actual, effectiveMany: state.effectiveMany, secret: state.secret };
});

vi.mock("../auth/auth.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../auth/auth.service")>();
	return {
		...actual,
		loginWithCredentials: vi.fn(async () => new Response(JSON.stringify({ authenticated: true }), { status: 200, headers: { "content-type": "application/json" } })),
	};
});

import { authRouter } from "../auth/auth.routes";
import { applyRuntimeSettings, createWorkerSettingsRefresher, resolveRuntimeSettingsEnv } from "./settings-runtime";

function defaultSettings() {
	const scopes = ["auth", "billing", "muse", "mail", "rewards", "site", "storage", "content", "runtime"] as const;
	return Object.fromEntries(scopes.map(scope => [scope, { version: 0, values: {}, refs: {} }]));
}

function baseEnv(overrides: Record<string, unknown> = {}): WorkerEnv {
	return {
		DB: {} as WorkerEnv["DB"],
		JWT_SECRET: "test-jwt-secret",
		SETTINGS_ENCRYPTION_KEY: "01".repeat(32),
		RESEND_API_KEY: "env-resend-key",
		RESEND_FROM: "Env <env@example.com>",
		SMTP_HOST: "smtp.env.example.com",
		AUTH_EMAIL_CODE_COOLDOWN_SECONDS: "99",
		...overrides,
	} as WorkerEnv;
}

describe("运行期设置快照", () => {
	beforeEach(() => {
		state.settings = defaultSettings();
		state.effectiveMany.mockReset();
		state.effectiveMany.mockImplementation(async () => state.settings);
		state.secret.mockReset();
		state.secret.mockResolvedValue("published-secret");
	});

	it("发布后的 mail 配置立即覆盖 .env 的邮件通道与密钥", async () => {
		state.settings.mail = {
			version: 2,
			values: {
				priority: ["resend", "aliyun", "smtp"],
				resend: { enabled: true, from: "pub@example.com", alias: "Pub", host: "", user: "" },
				aliyun: { enabled: false },
				smtp: { enabled: false, host: "", user: "" },
			},
			refs: { "resend.apiKey": "secret-ref-resend" },
		};
		const env = await resolveRuntimeSettingsEnv(baseEnv());
		expect(state.secret).toHaveBeenCalledWith(env.DB, expect.anything(), "secret-ref-resend", "mail", "resend.apiKey");
		expect(env.RESEND_API_KEY).toBe("published-secret");
		expect(env.RESEND_FROM).toBe("Pub <pub@example.com>");
		expect(env.SMTP_HOST).toBe("");
	});

	it("发布后的 auth 验证码冷却与登录开关立即覆盖 .env，未发布 mail 时不拦截 /auth/login", async () => {
		state.settings.auth = {
			version: 3,
			values: {
				registrationEnabled: true,
				passwordRegistrationEnabled: true,
				passwordLoginEnabled: true,
				emailLoginEnabled: true,
				passwordResetEnabled: false,
				emailCodeTtlSeconds: 900,
				emailCodeCooldownSeconds: 15,
			},
			refs: {},
		};
		const env = baseEnv();
		const resolved = await resolveRuntimeSettingsEnv(env);
		expect(resolved.AUTH_EMAIL_CODE_COOLDOWN_SECONDS).toBe("15");
		expect(resolved.AUTH_EMAIL_CODE_TTL_SECONDS).toBe("900");
		expect(resolved.AUTH_PASSWORD_LOGIN_ENABLED).toBe("1");
		expect(resolved.AUTH_EMAIL_LOGIN_ENABLED).toBe("1");
		expect(resolved.AUTH_PASSWORD_RESET_ENABLED).toBe("0");
		expect(resolved.AUTH_PASSWORD_REGISTRATION_ENABLED).toBe("1");
		// 未发布 mail：保留 .env 的发信配置，不能因为开启注册而抛错。
		expect(resolved.RESEND_API_KEY).toBe("env-resend-key");
		expect(resolved.RESEND_FROM).toBe("Env <env@example.com>");
		expect(resolved.SMTP_HOST).toBe("smtp.env.example.com");

		const app = new Hono<AppEnv>();
		app.use("*", async (c, next) => { await applyRuntimeSettings(c); return next(); });
		app.route("/auth", authRouter);
		const response = await app.request(
			"http://localhost/auth/login",
			{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "123456" }) },
			env,
		);
		expect(response.status).toBe(200);
	});

	it("billing 能力启用与逐能力计费开关写入运行环境", async () => {
		state.settings.billing = {
			version: 1,
			values: {
				chatEnabled: false,
				imageEnabled: false,
				videoEnabled: false,
				visionEnabled: false,
				workflowEnabled: false,
				chatBilling: false,
				imageBilling: false,
				videoBilling: false,
				visionBilling: false,
				workflowBilling: false,
			},
			refs: {},
		};
		const env = await resolveRuntimeSettingsEnv(baseEnv());
		expect(env.TAP_CHAT_ENABLED).toBe("0");
		expect(env.TAP_IMAGE_ENABLED).toBe("0");
		expect(env.TAP_VIDEO_ENABLED).toBe("0");
		expect(env.TAP_VISION_ENABLED).toBe("0");
		expect(env.TAP_WORKFLOW_ENABLED).toBe("0");
		expect(env.TAP_CHAT_BILLING_ENABLED).toBe("false");
		expect(env.TAP_IMAGE_BILLING_ENABLED).toBe("false");
		expect(env.TAP_VIDEO_BILLING_ENABLED).toBe("false");
		expect(env.TAP_VISION_BILLING_ENABLED).toBe("false");
		expect(env.TAP_WORKFLOW_BILLING_ENABLED).toBe("false");
	});

	it("worker 设置刷新在 TTL 内复用快照，过期后原地更新", async () => {
		const env = baseEnv();
		const refresh = createWorkerSettingsRefresher(env, { ttlMs: 30 });
		await refresh();
		state.settings.auth = { version: 4, values: { emailCodeCooldownSeconds: 20 }, refs: {} };
		await refresh();
		expect(state.effectiveMany).toHaveBeenCalledTimes(1);
		expect(env.AUTH_EMAIL_CODE_COOLDOWN_SECONDS).toBe("99");
		await new Promise(resolve => setTimeout(resolve, 40));
		await refresh();
		expect(state.effectiveMany).toHaveBeenCalledTimes(2);
		expect(env.AUTH_EMAIL_CODE_COOLDOWN_SECONDS).toBe("20");	});
});

import type { AppContext, WorkerEnv } from "../../types";

function readSwitch(env: Record<string, unknown>, key: string, fallback: boolean): boolean {
	const rawValue = env[key] ?? globalThis.process?.env?.[key];
	if (typeof rawValue !== "string" || !rawValue.trim()) return fallback;
	return !["0", "false", "off", "no"].includes(rawValue.trim().toLowerCase());
}

/** 未注入开关时保持 .env 时代的默认开启行为；管理端发布 auth 后按发布值覆盖。 */
export function isPasswordLoginEnabled(env: WorkerEnv): boolean {
	return readSwitch(env as Record<string, unknown>, "AUTH_PASSWORD_LOGIN_ENABLED", true);
}

export function isEmailLoginEnabled(env: WorkerEnv): boolean {
	return readSwitch(env as Record<string, unknown>, "AUTH_EMAIL_LOGIN_ENABLED", true);
}

export function isPasswordResetEnabled(env: WorkerEnv): boolean {
	return readSwitch(env as Record<string, unknown>, "AUTH_PASSWORD_RESET_ENABLED", true);
}

export function authSwitchDisabled(c: AppContext, input: { code: string; message: string }): Response {
	return c.json({ error: input.message, code: input.code }, 403);
}

import type { AppContext, WorkerEnv } from "../../types";
import { effectiveMany, secret } from "./settings.service";
import { schemas } from "./settings-schema";
import { queryAll } from "../../db/db";

const RUNTIME_SCOPES = ["auth", "billing", "muse", "mail", "rewards", "site", "storage", "content", "runtime"] as const;
const MAIL_ENV_KEYS = ["RESEND_API_KEY", "RESEND_FROM", "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_FROM", "ALIYUN_EMAIL_ACCESS_KEY_ID", "ALIYUN_EMAIL_ACCESS_KEY_SECRET", "ALIYUN_EMAIL_FROM"];

/**
 * 把数据库里已发布的设置快照合并进一份独立环境副本；请求与后台 worker 都走这里。
 * 未发布的组保留部署 `.env`，管理端发布后优先覆盖 `.env`。
 */
export async function resolveRuntimeSettingsEnv(input: WorkerEnv): Promise<WorkerEnv> {
	const env: WorkerEnv = { ...input };
	const settings = await effectiveMany(env.DB, RUNTIME_SCOPES);
	const ctx = { env } as AppContext;

	const auth = settings.auth;
	if (auth.version) {
		const a = schemas.auth.parse(auth.values);
		env.AUTH_PASSWORD_REGISTRATION_ENABLED = a.registrationEnabled && a.passwordRegistrationEnabled ? "1" : "0";
		env.AUTH_PASSWORD_LOGIN_ENABLED = a.passwordLoginEnabled ? "1" : "0";
		env.AUTH_EMAIL_LOGIN_ENABLED = a.emailLoginEnabled ? "1" : "0";
		env.AUTH_PASSWORD_RESET_ENABLED = a.passwordResetEnabled ? "1" : "0";
		env.AUTH_REGISTER_WELCOME_CREDITS = String(a.welcomeCredits);
		env.AUTH_SESSION_TTL_DAYS = String(a.sessionTtlDays);
		env.AUTH_MAX_ACTIVE_SESSIONS = String(a.maxActiveSessions);
		env.AUTH_EMAIL_CODE_TTL_SECONDS = String(a.emailCodeTtlSeconds);
		env.AUTH_EMAIL_CODE_COOLDOWN_SECONDS = String(a.emailCodeCooldownSeconds);
		env.AUTH_EMAIL_CODE_MAX_ATTEMPTS = String(a.emailCodeMaxAttempts);
		env.AUTH_EMAIL_CODE_HOURLY_LIMIT = String(a.emailCodeHourlyLimit);
		env.AUTH_EMAIL_CODE_DAILY_LIMIT = String(a.emailCodeDailyLimit);
		env.AUTH_EMAIL_DEV_ECHO = "0";
	}

	const billing = settings.billing;
	if (billing.version) {
		const b = schemas.billing.parse(billing.values);
		env.TAP_CREDITS_PER_CNY = String(b.creditsPerCny);
		env.TAP_CHAT_RESERVATION_CREDITS = String(b.chatReservationCredits);
		env.TAP_CHAT_ENABLED = b.chatEnabled ? "1" : "0";
		env.TAP_IMAGE_ENABLED = b.imageEnabled ? "1" : "0";
		env.TAP_VIDEO_ENABLED = b.videoEnabled ? "1" : "0";
		env.TAP_VISION_ENABLED = b.visionEnabled ? "1" : "0";
		env.TAP_WORKFLOW_ENABLED = b.workflowEnabled ? "1" : "0";
		env.TAP_CHAT_BILLING_ENABLED = b.chatBilling ? "true" : "false";
		env.TAP_IMAGE_BILLING_ENABLED = b.imageBilling ? "true" : "false";
		env.TAP_VIDEO_BILLING_ENABLED = b.videoBilling ? "true" : "false";
		env.TAP_VISION_BILLING_ENABLED = b.visionBilling ? "true" : "false";
		env.TAP_WORKFLOW_BILLING_ENABLED = b.workflowBilling ? "true" : "false";
	}

	const content = settings.content;
	if (content.version) {
		const ct = schemas.content.parse(content.values);
		env.TAP_HOME_CHAT_DIRECT = ct.homeChatDirectEnabled ? "1" : "0";
	}

	const storage = settings.storage;
	if (storage.version) {
		const st = schemas.storage.parse(storage.values);
		env.OBJECT_STORAGE_PROVIDER = st.provider === "r2" || st.provider === "tos" ? st.provider : undefined;
		if (st.provider === "local" && st.localPublicBaseUrl) env.LOCAL_ASSET_PUBLIC_BASE_URL = st.localPublicBaseUrl;
	}

	const muse = settings.muse;
	if (muse.version) {
		env.MUSE2API_BASE_URL = String(muse.values.baseUrl);
		env.MUSE2API_API_KEY = muse.refs.apiKey ? await secret(env.DB, ctx, muse.refs.apiKey, "muse", "apiKey") : "";
	}

	const rewards = settings.rewards;
	if (rewards.version) {
		const r = schemas.rewards.parse(rewards.values);
		env.CHECKIN_CREDITS = String(r.checkInCredits);
		env.REFERRAL_ENABLED = r.referralEnabled ? "1" : "0";
	}

	const runtime = settings.runtime;
	if (runtime.version) {
		const rt = schemas.runtime.parse(runtime.values);
		env.PROMPT_EVOLUTION_CRON = rt.promptEvolutionCron;
		env.PROMPT_EVOLUTION_TZ = rt.promptEvolutionTimezone;
		env.WORKFLOW_NODE_WORKER_CONCURRENCY = String(rt.workflowNodeConcurrency);
		env.WORKFLOW_ITEM_CONCURRENCY_LIMIT = String(rt.workflowItemConcurrencyLimit);
		env.ASYNC_AGENT_CONTINUATION_CONCURRENCY = String(rt.asyncAgentContinuationConcurrency);
		env.AGENTS_BRIDGE_TIMEOUT_MS = String(rt.agentsBridgeTimeoutMs);
		env.AGENTS_REMOTE_TOOL_TIMEOUT_MS = String(rt.agentsRemoteToolTimeoutMs);
		env.VIDEO_SYNC_WAIT_TIMEOUT_MS = String(rt.videoSyncWaitTimeoutMs);
		env.VIDEO_SYNC_POLL_INTERVAL_MS = String(rt.videoSyncPollIntervalMs);
		env.INPROCESS_MEDIA_RECOVERY_EVERY_MS = String(rt.inprocessMediaRecoveryEveryMs);
	}

	const site = settings.site;
	if (site.version) {
		const s = schemas.site.parse(site.values);
		env.SITE_NAME = s.name;
	}

	const mail = settings.mail;
	if (mail.version) {
		for (const key of MAIL_ENV_KEYS) env[key] = "";
		const m = schemas.mail.parse(mail.values);
		const first = m.priority.find(id => m[id].enabled);
		if (first) {
			const ch = m[first];
			const key = async (field: string) => mail.refs[field] ? secret(env.DB, ctx, mail.refs[field], "mail", field) : "";
			if (first === "resend") { env.RESEND_FROM = `${ch.alias} <${ch.from}>`; env.RESEND_API_KEY = await key("resend.apiKey"); }
			if (first === "smtp") { env.SMTP_HOST = ch.host; env.SMTP_PORT = String(ch.port); env.SMTP_SECURE = ch.secure ? "1" : "0"; env.SMTP_USER = ch.user; env.SMTP_PASS = await key("smtp.password"); env.SMTP_FROM = `${ch.alias} <${ch.from}>`; }
			if (first === "aliyun") { env.ALIYUN_EMAIL_ACCESS_KEY_ID = await key("aliyun.accessKeyId"); env.ALIYUN_EMAIL_ACCESS_KEY_SECRET = await key("aliyun.accessKeySecret"); env.ALIYUN_EMAIL_FROM = ch.from; env.ALIYUN_EMAIL_FROM_ALIAS = ch.alias; }
		}
	}
	return env;
}

/** 请求持有独立快照，不改进程环境；worker 每次执行同样重新读取数据库。 */
export async function applyRuntimeSettings(c: AppContext): Promise<void> {
	c.env = await resolveRuntimeSettingsEnv(c.env);
}

/**
 * 独立 worker 的轻量设置快照：TTL 内复用上次结果，不每次轮询都查库；
 * 过期后重新读取并原地更新 env，已启动的闭包可直接读到新配置。
 */
export function createWorkerSettingsRefresher(env: WorkerEnv, options?: { ttlMs?: number }): () => Promise<WorkerEnv> {
	const base: WorkerEnv = { ...env };
	const ttlMs = options?.ttlMs ?? 15_000;
	let expiresAt = 0;
	let inflight: Promise<WorkerEnv> | null = null;
	return async () => {
		if (Date.now() < expiresAt) return env;
		if (!inflight) {
			inflight = resolveRuntimeSettingsEnv(base)
				.then(next => {
					Object.assign(env, next);
					expiresAt = Date.now() + ttlMs;
					return env;
				})
				.finally(() => { inflight = null; });
		}
		return inflight;
	};
}

export async function runtimeObservation(c: AppContext, scope: string) {
	const active = await effectiveMany(c.env.DB, [scope as never]).then(map => map[scope]);
	const tests = await queryAll<{ id: string; version: number; kind: string; outcome: string; checked_at: string; safe_result: unknown }>(c.env.DB, `SELECT id,version,kind,outcome,checked_at,safe_result FROM setting_tests WHERE scope=? ORDER BY checked_at DESC LIMIT 5`, [scope]);
	return { scope, desiredVersion: active?.version ?? 0, appliedVersion: active?.version ?? 0, syncState: "DATABASE_LIVE", instances: [{ id: "database", version: active?.version ?? 0, lagSeconds: 0 }], lastTests: tests, failedStage: null };
}

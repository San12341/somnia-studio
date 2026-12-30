/**
 * 运行时构建元数据（EXP-92 OBS-01 探针进程内直读，D4）。
 * 自 app.ts 抽出：/health/version 与 observability 探针共用同一实现，防字段漂移。
 */

export const API_BOOT_TIME_ISO = new Date().toISOString();

export function readRuntimeBuildVersionMeta(): {
	version: string;
	gitHash: string;
	buildTime: string;
	pid: number | null;
} {
	const processRef = (globalThis as any)?.process;
	const env = processRef?.env || {};
	const version = String(env.TAP_API_VERSION || env.npm_package_version || "0.1.0");
	const gitHash = String(
		env.TAP_BUILD_GIT_SHA ||
			env.GIT_COMMIT_SHA ||
			env.VERCEL_GIT_COMMIT_SHA ||
			"unknown",
	).trim();
	const buildTime = String(
		env.TAP_BUILD_TIME ||
			env.BUILD_TIME ||
			env.VERCEL_GIT_COMMIT_TIMESTAMP ||
			"unknown",
	).trim();
	const pidRaw = Number(processRef?.pid);
	const pid = Number.isFinite(pidRaw) && pidRaw > 0 ? Math.trunc(pidRaw) : null;
	return { version, gitHash, buildTime, pid };
}

export function readRuntimeUptimeMs(): number | null {
	const bootAt = Date.parse(API_BOOT_TIME_ISO);
	return Number.isFinite(bootAt) ? Math.max(0, Date.now() - bootAt) : null;
}

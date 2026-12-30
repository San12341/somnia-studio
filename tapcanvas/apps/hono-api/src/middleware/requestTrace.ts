import type { Next } from "hono";
import type { AppContext } from "../types";
import { appendTraceEvent, ensureRequestId, getTraceSnapshot, initTrace } from "../trace";
import { insertApiRequestLog, stringifyTraceJson } from "../modules/observability/request-logs.repo";
import { incrementRequestMetrics, resolveSlowThresholdMs } from "../modules/observability/request-metrics";
import {
	incrementErrorLogCounter,
	readErrorLogPolicyWithNodeFallback,
	shouldPersistError,
} from "../modules/observability/error-log-policy";

const DEFAULT_HEARTBEATS_MS = [30_000, 120_000, 600_000, 1_800_000];

function parseNumberEnv(raw: unknown): number | null {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return null;
	return Math.max(0, Math.floor(n));
}

function getSlowThresholdMs(c: AppContext): number {
	// EXP-92 D2：阈值解析切至共享 helper，与 OBS-02 读取端同源防漂移；
	// Node 运行时 c.env 只拷贝选定 key，显式注入缺失时回退 process.env。
	return resolveSlowThresholdMs((c.env as Record<string, unknown>)?.REQUEST_TRACE_SLOW_MS);
}

function getHeartbeatThresholdsMs(c: AppContext): number[] {
	const raw = String((c.env as any).REQUEST_TRACE_HEARTBEATS_MS ?? "").trim();
	if (!raw) return DEFAULT_HEARTBEATS_MS;
	const parsed = raw
		.split(",")
		.map((x) => parseNumberEnv(x))
		.filter((x): x is number => typeof x === "number" && x > 0);
	return parsed.length ? parsed : DEFAULT_HEARTBEATS_MS;
}

function safePath(c: AppContext): string {
	try {
		const url = new URL(c.req.url);
		return url.pathname || "/";
	} catch {
		return "/";
	}
}

function safeMethod(c: AppContext): string {
	return (c.req.method || "UNKNOWN").toUpperCase();
}

function emitTraceLog(line: Record<string, unknown>) {
	try {
		console.warn(JSON.stringify(line));
	} catch {
		console.warn(String(line));
	}
}

export async function requestTraceMiddleware(c: AppContext, next: Next) {
	const startedAtMs = Date.now();
	const requestId = ensureRequestId(c);
	initTrace(c, startedAtMs);

	// Echo the trace ID so callers (frontend, curl) can correlate logs
	try { c.header("X-Trace-ID", requestId); } catch { /* streaming response – header already sent */ }

	const path = safePath(c);
	const method = safeMethod(c);

	let finished = false;
	let abortedAtMs: number | null = null;
	const abortSignal = c.req.raw.signal as AbortSignal | undefined;
	const onAbort = () => {
		abortedAtMs = Date.now();
		appendTraceEvent(c, "request:client_abort", {
			elapsedMs: Math.max(0, abortedAtMs - startedAtMs),
		});
		emitTraceLog({
			ts: new Date().toISOString(),
			type: "request_trace",
			event: "client_abort",
			requestId,
			method,
			path,
			elapsedMs: Math.max(0, abortedAtMs - startedAtMs),
			stage: getTraceSnapshot(c).stage,
		});
	};

	try {
		abortSignal?.addEventListener("abort", onAbort, { once: true });
	} catch {
		// ignore
	}

	const heartbeats = Array.from(new Set(getHeartbeatThresholdsMs(c)))
		.filter((x) => x > 0)
		.sort((a, b) => a - b);
	let heartbeatTimer: any = null;
	const scheduleHeartbeat = (idx: number) => {
		if (idx >= heartbeats.length) return;
		const prev = idx === 0 ? 0 : heartbeats[idx - 1]!;
		const delay = Math.max(0, heartbeats[idx]! - prev);
		heartbeatTimer = setTimeout(() => {
			if (finished) return;
			const snap = getTraceSnapshot(c);
			emitTraceLog({
				ts: new Date().toISOString(),
				type: "request_trace",
				event: "still_running",
				requestId,
				method,
				path,
				elapsedMs: Math.max(0, Date.now() - startedAtMs),
				stage: snap.stage,
			});
			scheduleHeartbeat(idx + 1);
		}, delay);
		(heartbeatTimer as any)?.unref?.();
	};
	scheduleHeartbeat(0);

	try {
		await next();
	} finally {
		finished = true;
		if (heartbeatTimer) {
			try {
				clearTimeout(heartbeatTimer);
			} catch {
				// ignore
			}
		}
		try {
			abortSignal?.removeEventListener?.("abort", onAbort as any);
		} catch {
			// ignore
		}

		const durationMs = Math.max(0, Date.now() - startedAtMs);
		const slowMs = getSlowThresholdMs(c);
		const aborted = abortedAtMs !== null;
		const isSlow = durationMs >= slowMs;
		const status = typeof c.res?.status === "number" ? c.res.status : null;

		const snap = getTraceSnapshot(c);
		const userId = c.get("userId");
		const apiKeyId = c.get("apiKeyId");
		const nowIso = new Date().toISOString();

		// Always emit every request to stdout so Loki captures the full picture
		emitTraceLog({
			ts: nowIso,
			type: "request_trace",
			event: "request_finished",
			requestId,
			method,
			path,
			status,
			aborted,
			durationMs,
			slow: isSlow,
			stage: snap.stage,
			userId: typeof userId === "string" ? userId : null,
			apiKeyId: typeof apiKeyId === "string" ? apiKeyId : null,
		});

		// EXP-92 OP-3：Redis 分钟桶指标写入（fire-and-forget，桶按请求开始分钟归属，
		// 跨分钟请求不拆分）。同步函数无 await；Redis 未配置/写失败静默丢弃（R1）。
		try {
			incrementRequestMetrics({ startedAtMs, status, aborted, isSlow });
		} catch {
			// 永不影响请求
		}

		// Persist detailed trace to DB only for slow or aborted requests (write budget)
		// EXP-94 改进点 1：新增第三类——status≥400 报错请求（三道闸：开关 → status →
		// 采样[B' 豁免仅跳过 4xx 采样] → 限频）。aborted/slow 请求无条件落库、不受采样
		// 与限频影响（维持现状）；限频超限丢弃落库但 stdout log_budget_dropped 留痕。
		let persistErrorAllowed = false;
		if (!aborted && !isSlow && status !== null && status >= 400) {
			const decision = shouldPersistError({
				status,
				requestId,
				// DEF-94-01：Node 形态（选定键投影不含 REQUEST_LOG_* 三键）必须值级
				// 回退 process.env；与 OBS-03 meta 端点共用同一读取函数（口径一致）。
				policy: readErrorLogPolicyWithNodeFallback(c.env as Record<string, unknown> | null),
				exempt4xxSampling: c.get("errorLogSamplingExempt") === true,
				nowMs: Date.now(),
			});
			if (decision.persist) {
				persistErrorAllowed = true;
			} else if (decision.reason === "rate_limited") {
				emitTraceLog({
					ts: nowIso,
					type: "request_trace",
					event: "log_budget_dropped",
					requestId,
					method,
					path,
					status,
					stage: snap.stage,
				});
				try {
					incrementErrorLogCounter("dropped", Date.now());
				} catch {
					// 永不影响请求
				}
			}
		}

		if (aborted || isSlow || persistErrorAllowed) {
			const traceJson = stringifyTraceJson({
				...(abortedAtMs ? { abortedAtMs: Math.max(0, abortedAtMs - startedAtMs) } : {}),
				stage: snap.stage,
				events: snap.events,
			});

			try {
				await insertApiRequestLog(c.env.DB, {
					id: requestId,
					userId: typeof userId === "string" ? userId : null,
					apiKeyId: typeof apiKeyId === "string" ? apiKeyId : null,
					method,
					path,
					status,
					stage: snap.stage,
					aborted,
					startedAt: new Date(startedAtMs).toISOString(),
					finishedAt: nowIso,
					durationMs,
					traceJson,
					nowIso,
				});
			} catch (err: any) {
				emitTraceLog({
					ts: nowIso,
					type: "request_trace",
					event: "persist_failed",
					requestId,
					method,
					path,
					message: err?.message || String(err),
				});
				// EXP-94 NB-2：落库失败观测计数（任何落库类型；fire-and-forget，失败静默）
				try {
					incrementErrorLogCounter("persistfail", Date.now());
				} catch {
					// 永不影响请求
				}
			}
		}
	}
}

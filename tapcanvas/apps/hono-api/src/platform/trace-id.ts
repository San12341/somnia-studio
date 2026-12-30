// EXP-95 api-contract §1.3 跨端统一 ID 清洗（TS 侧单一实现）：
// trim → [A-Za-z0-9._-] 白名单剔除 → 128 截断 → 空串由调用方按各端降级形态处理。
//
// 白名单不含 ':'（hono-api 入站白名单 trace.ts 允许 ':'，宽于本口径）：':' 形态 ID
// 在下游被清洗变形——与 muse2api 既有 R-4 行为一致，非新引入风险（design R9）。
// gRPC metadata / HTTP 出站头 / BullMQ payload originRequestId 三通道共用本函数，
// 保证同值跨端不漂移。

const TRACE_ID_FORBIDDEN_RE = /[^A-Za-z0-9._-]/g;
const TRACE_ID_MAX_LENGTH = 128;

export function sanitizeTraceRequestId(rawId?: string | null): string {
	const trimmed = (rawId ?? "").trim();
	if (!trimmed) return "";
	const sanitized = trimmed.replace(TRACE_ID_FORBIDDEN_RE, "");
	return sanitized.slice(0, TRACE_ID_MAX_LENGTH);
}

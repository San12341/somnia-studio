import { describe, expect, it } from "vitest";

import { sanitizeTraceRequestId } from "./trace-id";

// EXP-95 api-contract §1.3：trim → [A-Za-z0-9._-] 白名单剔除 → 128 截断 → 空""。
describe("sanitizeTraceRequestId (EXP-95 §1.3)", () => {
	it("passes whitelisted characters through", () => {
		expect(sanitizeTraceRequestId("req_abc-123.v2")).toBe("req_abc-123.v2");
	});

	it("trims surrounding whitespace and strips forbidden characters", () => {
		expect(sanitizeTraceRequestId("  a b:c/d\ne  ")).toBe("abcde");
	});

	it("truncates to 128 characters", () => {
		expect(sanitizeTraceRequestId("x".repeat(200)).length).toBe(128);
	});

	it("returns empty string for missing / blank / all-forbidden input", () => {
		expect(sanitizeTraceRequestId(undefined)).toBe("");
		expect(sanitizeTraceRequestId(null)).toBe("");
		expect(sanitizeTraceRequestId("   ")).toBe("");
		expect(sanitizeTraceRequestId(":::::")).toBe("");
	});
});

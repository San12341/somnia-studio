import { describe, expect, it } from "vitest";
import {
	campaignMetrics, extractTemplateVariables, normalizeAudience, normalizeTemplateVariables,
	renderNotificationTemplate, renderTemplateString, validateTemplateInput,
} from "./notifications.service";

describe("站内信批次统计口径", () => {
	it("按 5.4 样例重算：有效送达 800、主已读率 45%、历史已读率 40%", () => {
		const metrics = campaignMetrics({ frozen: 1000, pending: 0, stopped: 50, skipped: 30, failed: 20, delivered: 900, revokedUnread: 100, read: 360 });
		expect(metrics.effectiveDelivered).toBe(800);
		expect(metrics.visibleUnread).toBe(440);
		expect(metrics.readRate).toBe(0.45);
		expect(metrics.historicalReadRate).toBe(0.4);
		expect(metrics.conserved).toBe(true);
	});

	it("零分母显示为空而不是除零", () => {
		const metrics = campaignMetrics({ frozen: 0, pending: 0, stopped: 0, skipped: 0, failed: 0, delivered: 0, revokedUnread: 0, read: 0 });
		expect(metrics.readRate).toBeNull();
		expect(metrics.historicalReadRate).toBeNull();
	});
});

describe("消息模板与受众", () => {
	it("变量替换、缺值与未知变量检出，跳转链接按白名单过滤", () => {
		const variables = normalizeTemplateVariables([{ key: "orderNo", required: true }, { key: "credits", required: true }]);
		expect(variables.map(v => v.key)).toEqual(["orderNo", "credits"]);
		expect(extractTemplateVariables("订单 {{orderNo}} 到账 {{credits}} 和 {{extra}}")).toEqual(["orderNo", "credits", "extra"]);
		const snapshot = { key: "benefit_credit", version: 1, type: "benefit", title: "订单 {{orderNo}} 已到账", body: "到账 {{credits}} 积分", actionUrl: "/billing/orders/{{orderNo}}", variables };
		const ok = renderNotificationTemplate(snapshot, { orderNo: "S1", credits: 500 });
		expect(ok.missing).toEqual([]);
		expect(ok.title).toBe("订单 S1 已到账");
		expect(ok.actionUrl).toBe("/billing/orders/S1");
		const missing = renderNotificationTemplate(snapshot, { orderNo: "S1" });
		expect(missing.missing).toContain("credits");
		const badUrl = renderNotificationTemplate({ ...snapshot, actionUrl: "javascript:{{orderNo}}" }, { orderNo: "x", credits: 1 });
		expect(badUrl.actionUrl).toBeNull();
	});

	it("缺少变量替换返回缺值列表", () => {
		expect(renderTemplateString("你好 {{name}} {{name}}", {})).toEqual({ text: "你好  ", missing: ["name"] });
	});

	it("受众规则规范化，空集合不代表全员，组合与排除保留", () => {
		expect(() => normalizeAudience({})).toThrow();
		const spec = normalizeAudience({ match: "any", rules: [{ type: "active7d" }, { type: "lowBalance", thresholdCredits: 20 }], excludeUserIds: ["u1", "u1"] });
		expect(spec.match).toBe("any");
		expect(spec.rules).toEqual([{ type: "active7d" }, { type: "lowBalance", thresholdCredits: 20 }]);
		expect(spec.excludeUserIds).toEqual(["u1"]);
		const ids = normalizeAudience({ mode: "ids", ids: ["u1", "u1"], emails: ["A@B.com"] });
		expect(ids.rules[0]).toEqual({ type: "ids", ids: ["u1", "u1"], emails: ["a@b.com"] });
	});

	it("模板输入拒绝不安全链接与未知类型", () => {
		expect(() => validateTemplateInput({ key: "benefit_credit", type: "benefit", title: "t", body: "b", actionUrl: "javascript:alert(1)" })).toThrow();
		expect(() => validateTemplateInput({ key: "x", type: "unknown", title: "t", body: "b" })).toThrow();
		expect(validateTemplateInput({ key: "benefit_credit", type: "benefit", title: "t", body: "b", actionUrl: "/account" }).actionUrl).toBe("/account");
	});
});

import { describe, expect, it } from "vitest";
import { availableModerationActions, nextModerationState, normalizeShowcaseContent } from "./showcase.service";
import { validateValues, defaults } from "./settings-schema";

describe("门面与作品审核", () => {
	it("审核决定映射公开状态与可见性", () => {
		expect(nextModerationState("PENDING_REVIEW", "APPROVE")).toEqual({ state: "APPROVED", visibleChange: 1 });
		expect(nextModerationState("PENDING_REVIEW", "REJECT")).toEqual({ state: "REJECT", visibleChange: 0 });
		expect(nextModerationState("TAKEDOWN", "RESTORE")).toEqual({ state: "RESTORED", visibleChange: 1 });
		expect(nextModerationState("APPEALED", "KEEP")).toEqual({ state: "TAKEDOWN", visibleChange: null });
		expect(() => nextModerationState("TAKEDOWN", "UNKNOWN")).toThrow();
		expect(availableModerationActions("PENDING_REVIEW")).toEqual(["APPROVE", "REJECT"]);
	});

	it("门面内容去重、拒绝空内容与非法权重", () => {
		const content = normalizeShowcaseContent({ assetIds: ["a1", "a1", " a2 "], projectIds: ["p1"], weights: { a1: 10, p1: 0 } });
		expect(content.assetIds).toEqual(["a1", "a2"]);
		expect(content.projectIds).toEqual(["p1"]);
		expect(content.weights).toEqual({ a1: 10, a2: 1, p1: 0 });
		expect(() => normalizeShowcaseContent({ assetIds: [] })).toThrow();
		expect(() => normalizeShowcaseContent({ assetIds: ["a1"], weights: { a1: -1 } })).toThrow();
	});
});

describe("Phase B 设置组", () => {
	it("邀请默认关闭且无 1000 分回退，启用必须配置预算、海报与有效期", () => {
		const rewards = defaults("rewards") as Record<string, unknown>;
		expect(rewards.referralEnabled).toBe(false);
		expect(rewards.inviteeExtraCredits).toBe(0);
		expect(rewards.referrerRewardCredits).toBe(0);
		expect(rewards.referralBudgetCredits).toBe(0);
		expect(() => validateValues("rewards", { referralEnabled: true }, {})).toThrow();
		expect(validateValues("rewards", {
			referralEnabled: true, referralPosterUrl: "https://cdn.example/p.png",
			referralStartAt: "2026-12-27T00:00:00Z", referralEndAt: "2027-01-27T00:00:00Z", referralBudgetCredits: 500,
		}, {})).toMatchObject({ referralEnabled: true, referralBudgetCredits: 500 });
	});

	it("十组配置均可解析，调度表达式与权重关系校验生效", () => {
		expect(Object.keys(defaults("storage"))).toContain("provider");
		expect(defaults("content")).toMatchObject({ homeChatDirectEnabled: true, imageUnderstandingModelKey: "muse-spark" });
		expect(() => validateValues("content", { interactionWeight: 0, freshnessWeight: 0 }, {})).toThrow();
		expect(() => validateValues("runtime", { promptEvolutionCron: "bad" }, {})).toThrow();
		expect(validateValues("runtime", {}, {})).toMatchObject({ promptEvolutionTimezone: "America/Los_Angeles" });
	});
});

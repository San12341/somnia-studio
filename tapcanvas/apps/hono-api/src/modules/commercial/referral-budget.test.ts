import { describe, expect, it } from "vitest";
import { budgetAllows } from "../referral/referral.service";
import { defaults, validateValues } from "./settings-schema";

describe("邀请奖励预算", () => {
	it("预算剩一次时并发两人只有一个通过（锁预算行后按 cap-granted 判定）", () => {
		const cap = 100; let granted = 0;
		expect(budgetAllows(cap, granted, 100)).toBe(true);
		granted += 100;
		expect(budgetAllows(cap, granted, 100)).toBe(false);
		expect(granted).toBe(100);
	});

	it("拒绝零或负奖励、超上限与超支", () => {
		expect(budgetAllows(100, 0, 0)).toBe(false);
		expect(budgetAllows(100, 90, 20)).toBe(false);
		expect(budgetAllows(100, 90, 10)).toBe(true);
	});

	it("邀请配置默认额外奖励与预算为 0，不启用时不会发放", () => {
		const rewards = defaults("rewards") as Record<string, unknown>;
		expect(rewards.referralEnabled).toBe(false);
		expect(rewards.inviteeExtraCredits).toBe(0);
		expect(rewards.referrerRewardCredits).toBe(0);
		expect(rewards.referralBudgetCredits).toBe(0);
		expect(() => validateValues("rewards", { referralEnabled: true, referralPosterUrl: "https://cdn.example/p.png", referralStartAt: "2026-01-01T00:00:00Z", referralEndAt: "2026-02-01T00:00:00Z", referralBudgetCredits: 0 }, {})).toThrow();
	});
});

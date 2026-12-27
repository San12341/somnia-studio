import { describe, expect, it } from "vitest";
import {
	cycleMonths, deriveDurationDays, formatLocalAnchor, localDateString, nextLocalMidnight, nthPeriodStart,
	parseAnchorLocal, periodEnd, renewalDoesNotOverlap, grantSchedule,
} from "./membership-schedule";

function localIso(anchor: string, months: number, tz = "Asia/Shanghai"): string {
	const d = nthPeriodStart(anchor, months, tz);
	return formatLocalAnchor(d, tz);
}

describe("周期会员发分日程", () => {
	it("2028-01-31 购买季付：月授予 1/31、2/29、3/31，期末 4/30", () => {
		const anchor = "2028-01-31T10:00:00";
		expect(cycleMonths("quarterly")).toBe(3);
		const schedule = grantSchedule(anchor, 3, "Asia/Shanghai");
		expect(schedule.grants.map(d => formatLocalAnchor(d, "Asia/Shanghai"))).toEqual([
			"2028-01-31T10:00:00", "2028-02-29T10:00:00", "2028-03-31T10:00:00",
		]);
		expect(formatLocalAnchor(schedule.endAt, "Asia/Shanghai")).toBe("2028-04-30T10:00:00");
		expect(schedule.grants[1].getTime()).toBeLessThan(schedule.grants[2].getTime());
	});

	it("从原始锚点递推不逐月漂移：1/31 月付在 2 月取 29、3 月回到 31", () => {
		const anchor = "2028-01-31T08:30:00";
		expect(localIso(anchor, 1)).toBe("2028-02-29T08:30:00");
		expect(localIso(anchor, 2)).toBe("2028-03-31T08:30:00");
		expect(localIso(anchor, 13)).toBe("2029-02-28T08:30:00");
	});

	it("非闰年与跨年月末钳制正确", () => {
		expect(localIso("2027-01-31T00:00:00", 1)).toBe("2027-02-28T00:00:00");
		expect(localIso("2027-12-31T00:00:00", 1)).toBe("2028-01-31T00:00:00");
		expect(localIso("2028-02-29T12:00:00", 12)).toBe("2029-02-28T12:00:00");
	});

	it("排他结束时刻与派生天数允许闰年 366 天，续期不重叠", () => {
		const anchor = "2028-01-01T00:00:00";
		const end = periodEnd(anchor, 12, "Asia/Shanghai");
		expect(formatLocalAnchor(end, "Asia/Shanghai")).toBe("2029-01-01T00:00:00");
		expect(deriveDurationDays(nthPeriodStart(anchor, 0, "Asia/Shanghai"), end)).toBe(366);
		expect(renewalDoesNotOverlap(end.toISOString(), end.toISOString())).toBe(true);
		expect(renewalDoesNotOverlap(end.toISOString(), new Date(end.getTime() - 1000).toISOString())).toBe(false);
	});

	it("锚点解析与日赠次日本地零点到期", () => {
		expect(parseAnchorLocal("2028-01-31T10:00:00")).toEqual({ year: 2028, month: 1, day: 31, hour: 10, minute: 0, second: 0 });
		const now = new Date("2028-01-31T15:59:59.000Z"); // 北京时间 23:59:59
		expect(localDateString(now, "Asia/Shanghai")).toBe("2028-01-31");
		const midnight = nextLocalMidnight(now, "Asia/Shanghai");
		expect(midnight.toISOString()).toBe("2028-01-31T16:00:00.000Z");
		expect(formatLocalAnchor(midnight, "Asia/Shanghai")).toBe("2028-02-01T00:00:00");
	});
});

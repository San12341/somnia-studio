export type MembershipCycle = "monthly" | "quarterly" | "annual";

export function cycleMonths(cycle: string): number {
	if (cycle === "quarterly") return 3;
	if (cycle === "annual") return 12;
	return 1;
}

export function localDateParts(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
	}).formatToParts(date);
	const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value ?? 0);
	return { year: read("year"), month: read("month"), day: read("day"), hour: read("hour"), minute: read("minute"), second: read("second") };
}

function pad(n: number): string { return String(n).padStart(2, "0"); }

export function formatLocalAnchor(date: Date, timeZone: string): string {
	const p = localDateParts(date, timeZone);
	return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

export function parseAnchorLocal(anchorLocal: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } | null {
	const match = anchorLocal.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
	if (!match) return null;
	const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return null;
	return { year, month, day, hour: Number(match[4] || 0), minute: Number(match[5] || 0), second: Number(match[6] || 0) };
}

/** 本地墙钟时间转 UTC；按观察差值迭代两次处理夏令时与偏移。 */
export function localWallToUtc(year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string): Date {
	const targetWall = Date.UTC(year, month - 1, day, hour, minute, second);
	let guess = targetWall;
	for (let i = 0; i < 4; i += 1) {
		const observed = localDateParts(new Date(guess), timeZone);
		const observedWall = Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute, observed.second);
		const diff = targetWall - observedWall;
		if (diff === 0) break;
		guess += diff;
	}
	return new Date(guess);
}

function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 从原始本地锚点加 n 个月，目标月无该日取月末；不链式累加，避免 1/31 逐月漂移。 */
export function anchoredLocalDate(anchorLocal: string, addMonths: number): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
	const anchor = parseAnchorLocal(anchorLocal);
	if (!anchor) throw new Error("invalid anchor_local");
	const totalMonth = anchor.year * 12 + (anchor.month - 1) + addMonths;
	const year = Math.floor(totalMonth / 12);
	const month = (totalMonth % 12 + 12) % 12 + 1;
	const day = Math.min(anchor.day, daysInMonth(year, month));
	return { year, month, day, hour: anchor.hour, minute: anchor.minute, second: anchor.second };
}

/** 第 n 期（0 起始）开始时刻，从原始锚点按自然月递推，跨闰年与月末不漂移。 */
export function nthPeriodStart(anchorLocal: string, periodIndex: number, timeZone: string): Date {
	const d = anchoredLocalDate(anchorLocal, periodIndex);
	return localWallToUtc(d.year, d.month, d.day, d.hour, d.minute, d.second, timeZone);
}

/** 排他结束时刻 = 锚点 + totalMonths 个自然月（月末钳制）。 */
export function periodEnd(anchorLocal: string, totalMonths: number, timeZone: string): Date {
	return nthPeriodStart(anchorLocal, totalMonths, timeZone);
}

export function grantSchedule(anchorLocal: string, totalPeriods: number, timeZone: string): { grants: Date[]; endAt: Date } {
	const grants: Date[] = [];
	for (let i = 0; i < totalPeriods; i += 1) grants.push(nthPeriodStart(anchorLocal, i, timeZone));
	return { grants, endAt: periodEnd(anchorLocal, totalPeriods, timeZone) };
}

export function nextLocalMidnight(date: Date, timeZone: string): Date {
	const p = localDateParts(date, timeZone);
	const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
	return localWallToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0, timeZone);
}

export function localDateString(date: Date, timeZone: string): string {
	const p = localDateParts(date, timeZone);
	return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function deriveDurationDays(start: Date, end: Date): number {
	return Math.max(1, Math.ceil((end.getTime() - start.getTime()) / 86_400_000));
}

export function renewalDoesNotOverlap(currentEndAt: string, newStartAt: string): boolean {
	return Date.parse(newStartAt) >= Date.parse(currentEndAt);
}

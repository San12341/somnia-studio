import { describe, expect, it } from "vitest";
import {
	announcementMatches, announcementPreview, dismissUntil, nextChangeAt, renderAnnouncementHtml,
	sanitizeHtml, selectActiveAnnouncements, validateAnnouncementInput,
} from "./announcements.service";

function row(over: Record<string, unknown> = {}) {
	return {
		id: "a1", version: 1, position_key: "banner", audience: "all", title: "维护通知", source_format: "markdown",
		source_body: "内容", clean_html: "<p>内容</p>", button: null, start_at: "2026-12-27T00:00:00.000Z",
		end_at: "2026-12-27T12:00:00.000Z", priority: 1, sort_weight: 0, dismiss_policy: "version",
		notice_version: 1, state: "PUBLISHED", published_at: "2026-12-26T00:00:00.000Z", offline_at: null,
		...over,
	};
}

describe("全站公告时间窗与受众", () => {
	it("左闭右开时间窗，游客不可见登录专属公告", () => {
		const live = row();
		expect(announcementMatches(live, Date.parse("2026-12-27T00:00:00.000Z"), false)).toBe(true);
		expect(announcementMatches(live, Date.parse("2026-12-27T12:00:00.000Z"), false)).toBe(false);
		expect(announcementMatches(row({ audience: "authenticated" }), Date.parse("2026-12-27T01:00:00.000Z"), false)).toBe(false);
		expect(announcementMatches(row({ audience: "authenticated" }), Date.parse("2026-12-27T01:00:00.000Z"), true)).toBe(true);
		expect(announcementMatches(row({ state: "DRAFT" }), Date.parse("2026-12-27T01:00:00.000Z"), true)).toBe(false);
		expect(announcementMatches(row({ offline_at: "2026-12-26T01:00:00.000Z" }), Date.parse("2026-12-27T01:00:00.000Z"), true)).toBe(false);
	});

	it("按紧急优先、优先级降序、排序升序稳定选取，并给出下一次变化时间", () => {
		const now = Date.parse("2026-12-27T01:00:00.000Z");
		const rows = [
			row({ id: "b", priority: 10, sort_weight: 1 }),
			row({ id: "a", priority: 10, sort_weight: 0 }),
			row({ id: "m", position_key: "maintenance", priority: 0 }),
			row({ id: "future", start_at: "2026-12-27T02:00:00.000Z", end_at: "2026-12-27T03:00:00.000Z" }),
		];
		expect(selectActiveAnnouncements(rows, now, false).map(r => r.id)).toEqual(["m", "a", "b"]);
		expect(nextChangeAt(rows as never, now)).toBe("2026-12-27T02:00:00.000Z");
	});

	it("关闭策略给出对应截止时间", () => {
		const now = new Date("2026-12-27T01:00:00.000Z");
		expect(dismissUntil("version", now)).toBeNull();
		expect(Date.parse(dismissUntil("session", now)!)).toBeGreaterThan(now.getTime());
		expect(dismissUntil("day", now)).toBe("2026-12-27T16:00:00.000Z");
	});

	it("预览按时间与方法判定是否匹配", () => {
		const preview = announcementPreview(row({ audience: "authenticated" }) as never, "2026-12-27T01:00:00.000Z", false);
		expect(preview.matches).toBe(false);
		expect(announcementPreview(row() as never, "2026-12-27T01:00:00.000Z", true).matches).toBe(true);
	});
});

describe("公告内容清洗", () => {
	it("移除脚本、事件属性与危险协议，保留安全标签", () => {
		const html = sanitizeHtml('<script>alert(1)</script><p onclick="x()">你好 <a href="javascript:alert(1)">链接</a> <a href="https://example.com/a">外链</a></p><img src="http://evil/a.png"><img src="https://cdn.example/a.png" onerror="x">');
		expect(html).not.toContain("<script");
		expect(html).not.toContain("onclick");
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain("http://evil");
		expect(html).toContain('href="https://example.com/a"');
		expect(html).toContain('src="https://cdn.example/a.png"');
		expect(html).toContain("<p>你好");
	});

	it("Markdown 转换后同样清洗，拒绝非法时间窗和按钮链接", () => {
		const html = renderAnnouncementHtml("markdown", "# 标题\n\n**加粗** [站内](/account) [坏](javascript:alert(1))");
		expect(html).toContain("<h1>标题</h1>");
		expect(html).toContain("<strong>加粗</strong>");
		expect(html).not.toContain("javascript:");
		expect(() => validateAnnouncementInput({ positionKey: "banner", title: "x", sourceBody: "y", startAt: "2026-12-27T02:00:00Z", endAt: "2026-12-27T01:00:00Z" })).toThrow();
		expect(() => validateAnnouncementInput({ positionKey: "banner", title: "x", sourceBody: "y", startAt: "2026-12-27T01:00:00Z", endAt: "2026-12-27T02:00:00Z", button: { label: "去", url: "javascript:alert(1)" } })).toThrow();
	});
});

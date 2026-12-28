import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { canonical, confirm, csrfToken, preview, assertWrite } from "./security";
import { AdminUpdateUserRequestSchema } from "../user-admin/user-admin.schemas";

describe("单管理员操作契约", () => {
	it("拒绝旧提权参数", () => {
		expect(AdminUpdateUserRequestSchema.safeParse({ role: "admin" }).success).toBe(false);
		expect(AdminUpdateUserRequestSchema.safeParse({ role: null }).success).toBe(false);
	});
	it("请求摘要与对象键顺序无关", () => expect(canonical({ b: 2, a: [1, "a"] })).toBe(canonical({ a: [1, "a"], b: 2 })));
	it("确认绑定会话、版本和参数，强制原因", async () => {
		const app = new Hono<AppEnv>();
		app.get("/", c => {
			c.set("authSessionId", "session-one");
			const p = preview(c, "suspend", "global", 1, { suspended: true }, {});
			const data = { ...p, expectedRevision: 1, reason: "停收演练" };
			expect(() => confirm(c, "suspend", "global", 1, { suspended: true }, data)).not.toThrow();
			expect(() => confirm(c, "suspend", "global", 2, { suspended: true }, data)).toThrow();
			expect(() => confirm(c, "suspend", "global", 1, { suspended: false }, data)).toThrow();
			expect(() => confirm(c, "suspend", "global", 1, { suspended: true }, { ...data, reason: "" })).toThrow();
			c.set("authSessionId", "session-two");
			expect(() => confirm(c, "suspend", "global", 1, { suspended: true }, data)).toThrow();
			return c.json({ ok: true });
		});
		await app.request("http://localhost/", {}, { JWT_SECRET: "test-only-session-secret" });
	});
	it("Cookie 写操作需要同源令牌及幂等键", async () => {
		const app = new Hono<AppEnv>();
		app.post("/", c => {
			c.set("authSessionId", "session");
			expect(csrfToken(c)).toHaveLength(64);
			expect(() => assertWrite(c)).toThrow();
			return c.json({ ok: true });
		});
		await app.request("http://localhost/", { method: "POST", headers: { Cookie: "tap_token=test", Origin: "https://untrusted.example", "Idempotency-Key": "test-operation" } }, { JWT_SECRET: "test-only" });
	});
});

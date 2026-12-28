import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { AppError } from "../../middleware/error";
import { acceptZpayNotify } from "./payments.service";

/** 公网支付异步通知；独立协议，不经过登录中间件，也不输出 JSON 或错误原文。 */
export const paymentsRouter = new Hono<AppEnv>();
paymentsRouter.all("/zpay/notify", async (c) => {
	if (c.req.method !== "GET") return c.body("fail", 405, { "Content-Type": "text/plain; charset=utf-8" });
	try {
		await acceptZpayNotify(c);
		return c.body("success", 200, { "Content-Type": "text/plain; charset=utf-8" });
	} catch (err) {
		const status = err instanceof AppError && err.status >= 400 && err.status < 600 ? err.status : 503;
		return c.body("fail", status as 400 | 403 | 409 | 503, { "Content-Type": "text/plain; charset=utf-8" });
	}
});

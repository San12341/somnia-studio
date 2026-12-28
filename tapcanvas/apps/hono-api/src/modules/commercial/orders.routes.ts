import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../types";
import { authMiddleware } from "../../middleware/auth";
import { queryAll } from "../../db/db";
import { checkout, createAttempt, createOrder, order, orderDto, type Order } from "./orders.service";
import { enqueueVerify } from "./payments.service";
import { createUserRefundRequest } from "./refund.service";
import { assertWrite } from "./security";

export const ordersRouter = new Hono<AppEnv>();
ordersRouter.use("*", authMiddleware);
ordersRouter.use("*", async (c, next) => { c.header("Cache-Control", "no-store"); return next(); });
ordersRouter.get("/", async c => {
	const items = await queryAll<Order>(c.env.DB, `SELECT * FROM billing_orders WHERE buyer_id=? AND (?='' OR id<?) ORDER BY created_at DESC,id DESC LIMIT 20`, [c.get("userId"), c.req.query("cursor") || "", c.req.query("cursor") || ""]);
	return c.json({ items: items.map(orderDto), nextCursor: items.length === 20 ? items.at(-1)?.id : null });
});
ordersRouter.post("/", async c => {
	const input = z.object({ productId: z.string().min(1), version: z.number().int().positive(), type: z.enum(["alipay", "wxpay"]) }).strict().parse(await c.req.json());
	return c.json(await createOrder(c, input), 201);
});
ordersRouter.get("/:id", async c => c.json(orderDto(await order(c.env.DB, c.req.param("id"), c.get("userId")))));
ordersRouter.get("/:id/checkout", async c => c.json(await checkout(c, c.req.param("id"), c.get("userId"))));
ordersRouter.post("/:id/payment-attempts", async c => {
	const input = z.object({ mode: z.enum(["mapi", "submit"]).optional() }).strict().parse(await c.req.json());
	return c.json(await createAttempt(c, c.req.param("id"), input), 201);
});
ordersRouter.post("/:id/verify", async c => {
	assertWrite(c);
	await c.req.json().catch(() => ({}));
	return c.json(await enqueueVerify(c, c.req.param("id"), { userId: c.get("userId") }), 202);
});

ordersRouter.post("/:id/refund-requests", async (c) => {
	assertWrite(c);
	const input = await c.req.json().catch(() => ({}));
	return c.json(await createUserRefundRequest(c, c.req.param("id"), input), 202);
});

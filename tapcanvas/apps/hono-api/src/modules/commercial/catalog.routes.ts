import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../types";
import { authMiddleware } from "../../middleware/auth";
import { execute, queryAll, queryOne } from "../../db/db";
import { createProduct, createQuote, personalWallet, productDto, publishProduct, type Product } from "./catalog.service";
import { assertWrite, audit, confirm, fail, once } from "./security";
import { paymentStatus } from "./settings.service";
import { fetchMusePoolModels } from "../muse-pool/muse-pool.service";

export const catalogAdminRouter = new Hono<AppEnv>();
catalogAdminRouter.get("/products", async c => c.json({ items: (await queryAll<Product>(c.env.DB, `SELECT * FROM billing_products ORDER BY sku,version DESC LIMIT 100`)).map(productDto), nextCursor: null }));
catalogAdminRouter.post("/products", async c => { const input = await c.req.json(); return c.json(await c.env.DB.$transaction(tx => createProduct(tx, c, input)), 201); });
for (const action of ["publish", "offline"] as const) catalogAdminRouter.post(`/products/:id/${action}`, async c => { const input = await c.req.json(); return c.json(await c.env.DB.$transaction(tx => publishProduct(tx, c, c.req.param("id"), input, action === "offline"))); });
export const commercialBillingRouter = new Hono<AppEnv>();
commercialBillingRouter.use("*", authMiddleware);
commercialBillingRouter.use("*", async (c, next) => { c.header("Cache-Control", "no-store"); return next(); });
commercialBillingRouter.get("/products", async c => {
	const status = await paymentStatus(c.env.DB, c.env);
	return c.json({ items: (await queryAll<Product>(c.env.DB, `SELECT * FROM billing_products WHERE state='LIVE' ORDER BY sort_weight,sku`)).map(productDto), methods: [status.cfg.values.alipayEnabled && "alipay", status.cfg.values.wxpayEnabled && "wxpay"].filter(Boolean), enabled: status.effectiveEnabled, disabledReason: status.blockingReasons[0] || null });
});
commercialBillingRouter.post("/quotes", async c => {
	assertWrite(c);
	const input = z.object({ capability: z.string().min(1).max(40), modelKey: z.string().min(1).max(100), specKey: z.string().max(100).optional(), units: z.number().int().min(1).max(1000), inputClass: z.string().max(100).optional() }).strict().parse(await c.req.json());
	const buyer = c.get("userId")!; const wallet = await personalWallet(c, buyer);
	return c.json(await c.env.DB.$transaction(tx => once(tx, c, "quote.create", input, () => createQuote(c, buyer, input, wallet, undefined, tx))), 201);
});
export const pricingRouter = new Hono<AppEnv>();
pricingRouter.get("/versions", async c => {
	const modelKey = c.req.query("modelKey") || "";
	const state = c.req.query("state") || "";
	const rows = await queryAll<{ id: string; model_key: string; spec_key: string; capability: string; unit: string; credits: number; enabled: boolean; state: string; published_at: string | null }>(c.env.DB, `SELECT * FROM pricing_versions WHERE (?='' OR model_key=?) AND (?='' OR state=?) ORDER BY model_key,spec_key,capability,published_at DESC NULLS LAST,id DESC LIMIT 200`, [modelKey, modelKey, state, state]);
	return c.json({ items: rows.map(r => ({ id: r.id, modelKey: r.model_key, specKey: r.spec_key, capability: r.capability, unit: r.unit, credits: r.credits, enabled: r.enabled, state: r.state, publishedAt: r.published_at })), nextCursor: null });
});
pricingRouter.post("/versions", async c => {
	const input = z.object({ modelKey: z.string().min(1).max(100), specKey: z.string().max(100).default(""), capability: z.literal("generation").default("generation"), unit: z.literal("request").default("request"), credits: z.number().int().min(1).max(1_000_000_000), enabled: z.boolean() }).strict().parse(await c.req.json());
	if (!(await fetchMusePoolModels(c.env)).some(m => m.id === input.modelKey)) fail("MODEL_UNREGISTERED", "模型未登记");
	return c.json(await c.env.DB.$transaction(tx => once(tx, c, "price.create", input, async () => {
		const id = crypto.randomUUID();
		await execute(tx, `INSERT INTO pricing_versions(id,model_key,spec_key,capability,unit,credits,enabled,state) VALUES(?,?,?,?,?,?,?,'DRAFT')`, [id, input.modelKey, input.specKey, input.capability, input.unit, input.credits, input.enabled]);
		return { id, state: "DRAFT" };
	})), 201);
});
pricingRouter.post("/versions/:id/publish", async c => {
	const input = await c.req.json(); const id = c.req.param("id");
	return c.json(await c.env.DB.$transaction(tx => once(tx, c, "price.publish", { id, ...input }, async () => {
		const p = await queryOne<{ model_key: string; spec_key: string; credits: number; enabled: boolean; state: string }>(tx, `SELECT * FROM pricing_versions WHERE id=? FOR UPDATE`, [id]);
		if (!p || p.state !== "DRAFT") fail("PRICE_STALE", "价格草稿无效", 409);
		confirm(c, "price.publish", id, 0, { id }, input);
		await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, `price:${p.model_key}:${p.spec_key}`);
		await execute(tx, `UPDATE pricing_versions SET state='ARCHIVED' WHERE model_key=? AND spec_key=? AND state='LIVE'`, [p.model_key, p.spec_key]);
		await execute(tx, `UPDATE pricing_versions SET state='LIVE',published_at=now() WHERE id=?`, [id]);
		const now = new Date().toISOString();
		if (p.spec_key) await tx.model_credit_cost_specs.upsert({ where: { model_key_spec_key: { model_key: p.model_key, spec_key: p.spec_key } }, create: { model_key: p.model_key, spec_key: p.spec_key, cost: p.credits, enabled: p.enabled ? 1 : 0, created_at: now, updated_at: now }, update: { cost: p.credits, enabled: p.enabled ? 1 : 0, updated_at: now } });
		else await tx.model_credit_costs.upsert({ where: { model_key: p.model_key }, create: { model_key: p.model_key, cost: p.credits, enabled: p.enabled ? 1 : 0, created_at: now, updated_at: now }, update: { cost: p.credits, enabled: p.enabled ? 1 : 0, updated_at: now } });
		await audit(tx, c, "price.publish", id, input.reason, null, { modelKey: p.model_key, specKey: p.spec_key, credits: p.credits, enabled: p.enabled });
		return { id, state: "LIVE" };
	})));
});

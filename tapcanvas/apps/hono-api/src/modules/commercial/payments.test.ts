import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { parseZpayTime, planQueryPaid } from "./payments.service";
import type { Attempt, Order } from "./orders.service";

describe("ZPAY 主动查单判定", () => {
	const order = { id: "ord-1", pay_type: "alipay", amount_fen: 5000, snapshot: { name: "织梦工坊 5000积分包" } } as Order;
	const attempt = { id: "att-1", out_trade_no: "202612260001", expected_trade_no: "90001" } as Attempt;
	const cfg = { values: { pid: "1001" }, key: "TESTONLY" };
	const good = { code: 1, status: 1, pid: "1001", out_trade_no: "202612260001", trade_no: "90001", type: "alipay", money: "50.00", name: "织梦工坊 5000积分包", endtime: "2026-12-26 10:00:00" };

	it("状态字符串与整数等价并严格核商户、单号、方式、金额", () => {
		expect(planQueryPaid(order, attempt, cfg, good).paid).toBe(true);
		expect(planQueryPaid(order, attempt, cfg, { ...good, code: "1", status: "1" }).paid).toBe(true);
		expect(planQueryPaid(order, attempt, cfg, { ...good, status: "0" }).paid).toBe(false);
		expect(planQueryPaid(order, attempt, cfg, { ...good, money: "50" }).paid).toBe(true);
		expect(planQueryPaid(order, attempt, cfg, { ...good, money: "50.0" }).paid).toBe(true);
		for (const patch of [{ pid: "1002" }, { out_trade_no: "202612260002" }, { type: "wxpay" }, { money: "49.99" }, { trade_no: "90002" }, { name: "别的商品" }]) {
			const r = planQueryPaid(order, attempt, cfg, { ...good, ...patch });
			expect(r.paid).toBe(false);
			expect(r.conflict).toBe(true);
		}
		expect(planQueryPaid(order, attempt, cfg, { ...good, code: 0 }).paid).toBe(false);
		expect(planQueryPaid(order, attempt, cfg, { ...good, code: true }).paid).toBe(false);
	});
	it("时间按商户时区解析，缺时间返回 null", () => {
		expect(parseZpayTime("2026-12-26 10:00:00")).toBe("2026-12-26T02:00:00.000Z");
		expect(parseZpayTime("2026-12-26T02:00:00Z")).toBe("2026-12-26T02:00:00.000Z");
		expect(parseZpayTime("")).toBeNull();
		expect(parseZpayTime("not a date")).toBeNull();
	});
	it("通知 GET 只允许 GET，其他方法返回纯文本 fail", async () => {
		const app = new Hono<AppEnv>();
		const { paymentsRouter } = await import("./payments.routes");
		app.route("/payments", paymentsRouter);
		const res = await app.request("http://localhost/payments/zpay/notify", { method: "POST" }, { JWT_SECRET: "x" } as never);
		expect(res.status).toBe(405);
		expect(await res.text()).toBe("fail");
	});
});

import { describe, it, expect } from "vitest";
import { signature, verifySignature, parseNotify, yuanToFen, fenToYuan, outTradeNo, providerId, protocolEnum } from "./zpay-protocol";

describe("ZPAY 协议固定向量", () => {
	const common = { cid: "12,34", money: "50.00", name: "织梦工坊 5000积分包", notify_url: "https://pay.example.org/api/payments/zpay/notify", out_trade_no: "202612260001", pid: "1001", type: "alipay" };
	it.each([
		[{ ...common, clientip: "203.0.113.10", device: "pc" }, "fb6bd764e29b3d9a588e75fdc828598a"],
		[{ ...common, return_url: "https://app.example.org/billing/return" }, "8c6ae6a1d4ca80376c8595f1bcea7a83"],
		[{ money: "50.00", name: common.name, out_trade_no: common.out_trade_no, pid: "1001", trade_no: "90001", trade_status: "TRADE_SUCCESS", type: "alipay" }, "6635d1ac9c2390eb2f244e8cebf74abb"],
		[{ a: "0", b: "中文 空格", z: "A+B" }, "c39dee8ac836fa7181cbd0fe68e874fc"],
	])("按原文复算摘要", (fields, expected) => {
		const f = fields as Record<string, string>;
		expect(signature({ ...f, param: "", sign_type: "MD5", sign: "ignored" }, "TESTONLY")).toBe(expected);
		expect(verifySignature({ ...f, sign: expected as string, sign_type: "MD5" }, "TESTONLY")).toBe(true);
	});
	it("重复参数、非法 UTF-8 和非 MD5 拒绝", () => {
		for (const raw of ["pid=1&pid=1", "name=%FF", "x[]=1", "x=%0a"]) expect(() => parseNotify(raw)).toThrow();
		expect(parseNotify("x=A%2BB&y=0&z=%E4%B8%AD%E6%96%87+%E7%A9%BA%E6%A0%BC")).toEqual({ x: "A+B", y: "0", z: "中文 空格" });
		expect(verifySignature({ a: "0", sign: "0".repeat(32), sign_type: "SHA256" }, "TESTONLY")).toBe(false);
	});
	it("整数分精确处理，拒绝浮点与编号精度损失", () => {
		for (const money of ["50", "50.0", "50.00"]) expect(yuanToFen(money)).toBe(5000);
		for (const money of ["50.001", "5e1", "-50", " 50", "5,000", "0"]) expect(() => yuanToFen(money)).toThrow();
		expect(fenToYuan(5001)).toBe("50.01");
		expect(() => providerId(9007199254740992)).toThrow();
		expect(providerId("090001")).toBe("090001");
		expect(protocolEnum(true)).toBeNull();
		expect(outTradeNo()).toMatch(/^10\d{26}$/);
	});
});

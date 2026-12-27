import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppContext, WorkerEnv } from "../../types";
import { execute, queryAll, queryOne } from "../../db/db";
import { audit, canonical, confirm, fail, once, preview, type Confirmation } from "./security";
import { environment } from "./secrets";
import { originalConfig, type Attempt, type Order } from "./orders.service";
import { planQueryPaid } from "./payments.service";
import { protocolEnum, yuanToFen } from "./zpay-protocol";
import { ZpayGateway, type PaymentGateway } from "./zpay-gateway";
import { paymentStatus } from "./settings.service";

const MAX_CSV_BYTES = 10 * 1024 * 1024;
const MAX_CSV_ROWS = 50_000;
const TZ_OFFSETS: Record<string, string> = { "Asia/Shanghai": "+08:00", UTC: "+00:00", "Etc/UTC": "+00:00", "Asia/Tokyo": "+09:00" };
const EDITABLE_CASE_ACTIONS = ["VERIFY", "RETRY_GRANT", "OPEN_REFUND", "RECORD_EXTERNAL_REFUND", "ADD_EVIDENCE", "RECHECK"] as const;

type ImportRow = {
	rowNo: number; pid: string; outTradeNo: string; tradeNo: string; type: string; moneyFen: number;
	status: "0" | "1"; paidAt: string | null; refundMoneyFen: number | null; refundedAt: string | null; feeFen: number | null;
};
type ImportRecord = { id: string; merchant_ref: string; business_day: string; timezone: string; digest: string; rows_digest: string; mapping_version: string; column_map: unknown; totals: Record<string, unknown>; rows_json: ImportRow[]; invalid_json: Array<{ rowNo: number; code: string; message: string }>; environment: string; state: string; expires_at: string; created_at: string };
type RunRecord = { id: string; merchant_ref: string; mode: "QUERY" | "CSV"; import_id: string | null; previous_id: string | null; environment: string; starts_at: string; ends_at: string; state: string; totals: Record<string, unknown>; coverage: Record<string, unknown>; lease_until: string | null; attempts: number; created_at: string; completed_at: string | null };
type CaseRecord = { id: string; case_key: string; kind: string; object_ref: string; order_id: string | null; state: string; delta_fen: number | null; delta_credits: number | null; evidence_ref: string | null; revision: number; updated_at: string; created_at: string };

export function maskIdentifier(value: string): string {
	if (!value) return "";
	return value.length <= 6 ? "***" : `${value.slice(0, 2)}****${value.slice(-2)}`;
}

function sha256(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let inQuotes = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') { cell += '"'; i += 1; } else inQuotes = false;
			} else cell += ch;
			continue;
		}
		if (ch === '"') {
			if (cell.length > 0) fail("CSV_SYNTAX", "CSV 引号位置无效");
			inQuotes = true;
		} else if (ch === ",") { row.push(cell); cell = ""; }
		else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && text[i + 1] === "\n") i += 1;
			row.push(cell); cell = "";
			if (row.some(v => v !== "")) rows.push(row);
			row = [];
		} else cell += ch;
	}
	if (inQuotes) fail("CSV_SYNTAX", "CSV 存在未闭合引号");
	if (cell !== "" || row.length) { row.push(cell); if (row.some(v => v !== "")) rows.push(row); }
	return rows;
}

function parseZoneTime(raw: string, timezone: string): string | null {
	const value = raw.trim();
	if (!value) return null;
	if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value)) {
		const ms = Date.parse(value);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	}
	const m = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
	if (!m) return null;
	const offset = TZ_OFFSETS[timezone];
	if (!offset) return null;
	const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${offset}`);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseStrictZoneTime(raw: string, timezone: string): string | null {
	return parseZoneTime(raw, timezone);
}

function businessDayBounds(rawDay: string, timezone: string): { startsAt: string; endsAt: string } {
	const day = String(rawDay || "").slice(0, 10);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail("BUSINESS_DAY_INVALID", "业务日期格式无效");
	const offset = TZ_OFFSETS[timezone];
	if (!offset) fail("TIMEZONE_UNSUPPORTED", "暂不支持该时区");
	const start = Date.parse(`${day}T00:00:00${offset}`);
	if (!Number.isFinite(start)) fail("BUSINESS_DAY_INVALID", "业务日期无效");
	return { startsAt: new Date(start).toISOString(), endsAt: new Date(start + 86_400_000).toISOString() };
}

function normalizeColumnMap(raw: unknown): Record<string, string> {
	const allowed = new Set(["pid", "out_trade_no", "trade_no", "type", "money", "status", "paid_at", "refund_money", "refunded_at", "fee"]);
	const result: Record<string, string> = {};
	if (raw === undefined || raw === null || raw === "") return result;
	let parsed = raw;
	if (typeof raw === "string") {
		try { parsed = JSON.parse(raw); } catch { fail("COLUMN_MAP_INVALID", "列映射 JSON 无效"); }
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("COLUMN_MAP_INVALID", "列映射格式无效");
	for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
		if (!allowed.has(key) || typeof value !== "string" || !value.trim()) fail("COLUMN_MAP_INVALID", "未知或无效的列映射字段");
		result[key] = value.trim();
	}
	return result;
}

function headerIndex(headers: string[], canonical: string, map: Record<string, string>): number {
	const wanted = map[canonical] || canonical;
	const index = headers.indexOf(wanted);
	return index;
}

/** 解析并预览商户 CSV；错误行与重复行只给出安全摘要，确认导入前必须无错误。 */
export async function previewReconciliationImport(c: AppContext, input: { bytes: Buffer; merchantRef: string; businessDate: string; timezone?: string; encoding?: string; mappingVersion?: string; columnMap?: unknown }) {
	const envName = environment(c.env);
	const merchantRef = String(input.merchantRef || "").trim();
	if (!merchantRef || /[\x00-\x20\x7f?#&]/.test(merchantRef) || merchantRef.length > 80) fail("MERCHANT_INVALID", "商户引用无效");
	const expectedPid = merchantRef.replace(/^zpay:/, "");
	if (!/^[A-Za-z0-9]+$/.test(expectedPid)) fail("MERCHANT_INVALID", "商户引用缺少有效商户号");
	const businessDate = String(input.businessDate || "").trim();
	const timezone = String(input.timezone || "Asia/Shanghai").trim();
	const encoding = String(input.encoding || "utf8").trim().toLowerCase();
	const mappingVersion = String(input.mappingVersion || "zpay-v1").trim();
	if (!["utf8", "utf-8", "gb18030"].includes(encoding)) fail("ENCODING_UNSUPPORTED", "仅支持 UTF-8 或 GB18030");
	if (!/^[A-Za-z0-9._-]{1,40}$/.test(mappingVersion)) fail("MAPPING_VERSION_INVALID", "映射版本无效");
	const columnMap = normalizeColumnMap(input.columnMap);
	businessDayBounds(businessDate, timezone);
	if (!input.bytes.length) fail("CSV_EMPTY", "CSV 文件为空");
	if (input.bytes.length > MAX_CSV_BYTES) fail("CSV_TOO_LARGE", "CSV 文件超过 10 MiB");
	const digest = sha256(input.bytes);
	const existing = await queryOne<ImportRecord>(c.env.DB, `SELECT * FROM reconciliation_imports WHERE merchant_ref=? AND business_day=?::date AND digest=? AND mapping_version=?`, [merchantRef, businessDate, digest, mappingVersion]);
	if (existing) return previewFromRecord(existing);
	let text: string;
	try {
		text = new TextDecoder(encoding === "gb18030" ? "gb18030" : "utf-8", { fatal: true }).decode(input.bytes);
	} catch { fail("CSV_ENCODING_INVALID", "CSV 编码与声明不一致"); }
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	const table = parseCsv(text);
	const headers = (table.shift() || []).map(v => v.trim());
	if (!headers.length) fail("CSV_EMPTY", "CSV 缺少表头");
	if (new Set(headers).size !== headers.length) fail("CSV_DUPLICATE_HEADER", "CSV 存在重复表头");
	if (table.length > MAX_CSV_ROWS) fail("CSV_TOO_MANY_ROWS", "CSV 超过 5 万行");
	for (const canonicalName of ["out_trade_no", "trade_no", "type", "money", "status", "paid_at"]) {
		if (headerIndex(headers, canonicalName, columnMap) < 0) fail("CSV_COLUMNS_MISSING", "CSV 缺少必需列");
	}
	const col = (name: string) => headerIndex(headers, name, columnMap);
	const hasRefund = col("refund_money") >= 0;
	const hasFee = col("fee") >= 0;
	const rows: ImportRow[] = [];
	const invalid: Array<{ rowNo: number; code: string; message: string }> = [];
	const seenTradeNos = new Set<string>();
	let duplicateRows = 0;
	const cell = (line: string[], name: string) => { const i = col(name); return i >= 0 && i < line.length ? String(line[i] ?? "").trim() : ""; };
	for (const [index, line] of table.entries()) {
		const rowNo = index + 2;
		const addInvalid = (code: string, message: string) => invalid.push({ rowNo, code, message });
		const outTradeNo = cell(line, "out_trade_no");
		const tradeNo = cell(line, "trade_no");
		const type = cell(line, "type");
		const moneyRaw = cell(line, "money");
		const statusRaw = cell(line, "status");
		const paidAtRaw = cell(line, "paid_at");
		const pidCell = cell(line, "pid") || expectedPid;
		const refundRaw = hasRefund ? cell(line, "refund_money") : "";
		const refundedAtRaw = hasRefund ? cell(line, "refunded_at") : "";
		const feeRaw = hasFee ? cell(line, "fee") : "";
		if (!/^[A-Za-z0-9]{1,32}$/.test(outTradeNo) || !/^[A-Za-z0-9]{1,32}$/.test(tradeNo)) { addInvalid("IDENTIFIER_INVALID", "单号为空、超长或含非字母数字字符"); continue; }
		if (/[eE][+-]?\d+$/.test(outTradeNo) || /[eE][+-]?\d+$/.test(tradeNo)) { addInvalid("IDENTIFIER_SCIENTIFIC", "单号疑似科学计数法"); continue; }
		if (pidCell !== expectedPid) { addInvalid("MERCHANT_MISMATCH", "商户号与导入商户不一致"); continue; }
		if (type !== "alipay" && type !== "wxpay") { addInvalid("TYPE_INVALID", "支付方式无效"); continue; }
		if (statusRaw !== "0" && statusRaw !== "1") { addInvalid("STATUS_INVALID", "支付状态无效"); continue; }
		let moneyFen: number;
		let refundMoneyFen: number | null = null;
		let feeFen: number | null = null;
		const paidAt = paidAtRaw ? parseStrictZoneTime(paidAtRaw, timezone) : null;
		let refundedAt: string | null = null;
		try {
			moneyFen = yuanToFen(moneyRaw, statusRaw === "0");
			if (hasRefund && refundRaw !== "") refundMoneyFen = yuanToFen(refundRaw, true);
			if (hasFee && feeRaw !== "") feeFen = yuanToFen(feeRaw, true);
			if (refundedAtRaw !== "") refundedAt = parseStrictZoneTime(refundedAtRaw, timezone);
		} catch { addInvalid("AMOUNT_OR_TIME_INVALID", "金额或时间格式无效"); continue; }
		if (statusRaw === "1" && !paidAt) { addInvalid("PAID_AT_INVALID", "已支付行缺少有效完成时间"); continue; }
		if (refundedAtRaw !== "" && !refundedAt) { addInvalid("REFUNDED_AT_INVALID", "退款时间无效"); continue; }
		if (refundMoneyFen !== null && refundMoneyFen > moneyFen) { addInvalid("REFUND_EXCEEDS_PAID", "退款金额超过实收金额"); continue; }
		if (seenTradeNos.has(tradeNo)) { duplicateRows += 1; addInvalid("DUPLICATE_TRADE_NO", "交易号重复出现"); continue; }
		seenTradeNos.add(tradeNo);
		rows.push({ rowNo, pid: pidCell, outTradeNo, tradeNo, type, moneyFen, status: statusRaw as "0" | "1", paidAt, refundMoneyFen, refundedAt, feeFen });
	}
	const totals = computeImportTotals(rows, invalid.length, duplicateRows, hasRefund, hasFee);
	const rowsDigest = sha256(canonical(rows));
	const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
	const record: ImportRecord = {
		id: crypto.randomUUID(), merchant_ref: merchantRef, business_day: businessDate, timezone, digest, rows_digest: rowsDigest,
		mapping_version: mappingVersion, column_map: columnMap, totals, rows_json: rows, invalid_json: invalid.slice(0, 100),
		environment: envName, state: "PREVIEWED", expires_at: expiresAt, created_at: new Date().toISOString(),
	};
	await execute(c.env.DB, `INSERT INTO reconciliation_imports(id,merchant_ref,business_day,timezone,digest,rows_digest,mapping_version,column_map,totals,rows_json,invalid_json,environment,state,expires_at) VALUES(?,?,?::date,?,?,?,?,?::jsonb,?::jsonb,?::jsonb,?::jsonb,?,'PREVIEWED',?::timestamptz)`, [record.id, merchantRef, businessDate, timezone, digest, rowsDigest, mappingVersion, canonical(columnMap), canonical(totals), canonical(rows), canonical(invalid.slice(0, 100)), envName, expiresAt]);
	return previewFromRecord(record);
}

function computeImportTotals(rows: ImportRow[], invalidCount: number, duplicateRows: number, hasRefund: boolean, hasFee: boolean) {
	let receivedFen = 0; let refundFen = 0; let feeFen = 0; let refundUnknownRows = 0; let feeUnknownRows = 0;
	for (const row of rows) {
		if (row.status !== "1") continue;
		receivedFen += row.moneyFen;
		if (hasRefund && row.refundMoneyFen !== null) refundFen += row.refundMoneyFen; else refundUnknownRows += 1;
		if (hasFee && row.feeFen !== null) feeFen += row.feeFen; else feeUnknownRows += 1;
	}
	const refundComplete = refundUnknownRows === 0;
	const feeComplete = feeUnknownRows === 0;
	return {
		rows: rows.length, validRows: rows.length, invalidRows: invalidCount, duplicateRows,
		receivedFen, refundFen, feeFen, netFen: refundComplete && feeComplete ? receivedFen - refundFen - feeFen : null,
		feeUnknownRows, refundUnknownRows, feeComplete, refundComplete,
		refundColumnPresent: hasRefund, feeColumnPresent: hasFee,
	};
}

function formatFen(fen: number): string { return `${Math.floor(fen / 100)}.${String(fen % 100).padStart(2, "0")}`; }

function previewSample(rows: ImportRow[]) {
	return rows.slice(0, 20).map(r => ({
		rowNo: r.rowNo, outTradeNo: maskIdentifier(r.outTradeNo), tradeNo: maskIdentifier(r.tradeNo), type: r.type,
		money: formatFen(r.moneyFen), status: r.status, paidAt: r.paidAt,
		...(r.refundMoneyFen !== null ? { refundMoney: formatFen(r.refundMoneyFen) } : {}),
		...(r.feeFen !== null ? { fee: formatFen(r.feeFen) } : {}),
	}));
}

function previewFromRecord(record: ImportRecord) {
	return { importId: record.id, digest: record.digest, merchantRef: record.merchant_ref, businessDate: record.business_day, timezone: record.timezone, mappingVersion: record.mapping_version, expiresAt: record.expires_at, totals: record.totals, sample: previewSample(record.rows_json || []), invalidRows: record.invalid_json || [] };
}

export const runInputSchema = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("QUERY"), merchantRef: z.string().min(1).max(80), from: z.string().min(1).max(64), to: z.string().min(1).max(64), states: z.array(z.enum(["PENDING", "PAYING", "EXPIRED", "PAID"])).optional(), types: z.array(z.enum(["alipay", "wxpay"])).optional() }).strict(),
	z.object({ mode: z.literal("CSV"), importId: z.string().min(1).max(80), previousId: z.string().max(80).optional() }).strict(),
]);

export async function createReconciliationRun(c: AppContext, raw: unknown) {
	const parsed = runInputSchema.safeParse(raw);
	if (!parsed.success) fail("RUN_INPUT_INVALID", "对账任务参数无效");
	const input = parsed.data;
	const envName = environment(c.env);
	const id = crypto.randomUUID();
	if (input.mode === "CSV") {
		const record = await queryOne<ImportRecord>(c.env.DB, `SELECT * FROM reconciliation_imports WHERE id=?`, [input.importId]);
		if (!record) fail("IMPORT_NOT_FOUND", "对账导入不存在", 404);
		if (record.environment !== envName) fail("IMPORT_ENVIRONMENT_MISMATCH", "导入文件环境不一致", 409);
		const totals = record.totals as { invalidRows?: number; duplicateRows?: number };
		if (Number(totals.invalidRows || 0) > 0 || record.invalid_json.length > 0 || Number(totals.duplicateRows || 0) > 0) fail("IMPORT_NOT_CONFIRMABLE", "CSV 含错误或重复行，不能确认导入", 409);
		if (Date.parse(record.expires_at) <= Date.now()) fail("IMPORT_EXPIRED", "导入预览已过期，请重新上传", 409);
		if (sha256(canonical(record.rows_json || [])) !== record.rows_digest) fail("IMPORT_DIGEST_MISMATCH", "导入数据摘要不一致", 409);
		const bounds = businessDayBounds(record.business_day, record.timezone);
		await execute(c.env.DB, `INSERT INTO reconciliation_runs(id,merchant_ref,mode,import_id,previous_id,environment,starts_at,ends_at,state,totals,coverage) VALUES(?,?,'CSV',?,?,?,?::timestamptz,?::timestamptz,'QUEUED','{}'::jsonb,'{}'::jsonb)`, [id, record.merchant_ref, record.id, input.previousId || null, envName, bounds.startsAt, bounds.endsAt]);
		const row = await queryOne<RunRecord>(c.env.DB, `SELECT * FROM reconciliation_runs WHERE id=?`, [id]);
		await execute(c.env.DB, `INSERT INTO business_outbox(event_key,kind,object_id,state,payload_json) VALUES(?, 'reconciliation_run', ?, 'PENDING', ?::jsonb) ON CONFLICT DO NOTHING`, [`reconciliation_run:${id}`, id, canonical({ runId: id })]);
		return { id: row!.id, state: "QUEUED", mode: "CSV", traceId: c.req.header("X-Trace-ID") || crypto.randomUUID() };
	}
	const fromMs = Date.parse(input.from);
	const toMs = Date.parse(input.to);
	if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) fail("RUN_RANGE_INVALID", "对账时间范围无效");
	if (toMs - fromMs > 90 * 86_400_000) fail("RUN_RANGE_TOO_LARGE", "对账时间范围超过 90 天");
	if (!input.merchantRef || /[\x00-\x20\x7f?#&]/.test(input.merchantRef)) fail("MERCHANT_INVALID", "商户引用无效");
	await execute(c.env.DB, `INSERT INTO reconciliation_runs(id,merchant_ref,mode,environment,starts_at,ends_at,state,totals,coverage) VALUES(?,?,'QUERY',?,?::timestamptz,?::timestamptz,'QUEUED',?::jsonb,?::jsonb)`, [id, input.merchantRef, envName, new Date(fromMs).toISOString(), new Date(toMs).toISOString(), canonical({ filters: { states: input.states || null, types: input.types || null } }), canonical({ queryComplete: null })]);
	await execute(c.env.DB, `INSERT INTO business_outbox(event_key,kind,object_id,state,payload_json) VALUES(?, 'reconciliation_run', ?, 'PENDING', ?::jsonb) ON CONFLICT DO NOTHING`, [`reconciliation_run:${id}`, id, canonical({ runId: id })]);
	return { id, state: "QUEUED", mode: "QUERY", traceId: c.req.header("X-Trace-ID") || crypto.randomUUID() };
}

async function upsertCase(env: WorkerEnv, input: { caseKey: string; kind: string; objectRef: string; orderId?: string | null; deltaFen?: number | null; deltaCredits?: number | null }, runId: string, observed: Record<string, unknown>): Promise<string> {
	return await env.DB.$transaction(async tx => {
		const existing = await queryOne<CaseRecord>(tx, `SELECT * FROM reconciliation_cases WHERE case_key=? FOR UPDATE`, [input.caseKey]);
		let caseId: string;
		if (existing) {
			caseId = existing.id;
			if (existing.state !== "INVESTIGATING") {
				await execute(tx, `UPDATE reconciliation_cases SET state=CASE WHEN state IN ('RESOLVED','RECHECKED') THEN 'OPEN' ELSE state END,delta_fen=COALESCE(?,delta_fen),delta_credits=COALESCE(?,delta_credits),updated_at=now(),revision=revision+1 WHERE id=?`, [input.deltaFen ?? null, input.deltaCredits ?? null, caseId]);
			}
		} else {
			caseId = crypto.randomUUID();
			await execute(tx, `INSERT INTO reconciliation_cases(id,case_key,kind,object_ref,order_id,state,delta_fen,delta_credits,revision,updated_at) VALUES(?,?,?,?,?,'OPEN',?,?,1,now())`, [caseId, input.caseKey, input.kind, input.objectRef, input.orderId || null, input.deltaFen ?? null, input.deltaCredits ?? null]);
		}
		await execute(tx, `INSERT INTO reconciliation_findings(run_id,case_id,observed) VALUES(?,?,?::jsonb) ON CONFLICT(run_id,case_id) DO UPDATE SET observed=EXCLUDED.observed`, [runId, caseId, canonical(observed)]);
		return caseId;
	});
}

type RowInsert = { rowNo: number; outTradeNo: string | null; tradeNo: string | null; amountFen: number | null; paidAt: string | null; payType: string | null; refundFen: number | null; refundedAt: string | null; feeFen: number | null; status: string; result: string };

async function insertRunRow(tx: Parameters<typeof execute>[0], runId: string, row: RowInsert) {
	await execute(tx, `INSERT INTO reconciliation_rows(run_id,row_no,out_trade_no,trade_no,amount_fen,paid_at,pay_type,refund_fen,refunded_at,fee_fen,status,result) VALUES(?,?,?,?,?,?::timestamptz,?,?,?::timestamptz,?,?,?)`, [runId, row.rowNo, row.outTradeNo, row.tradeNo, row.amountFen, row.paidAt, row.payType, row.refundFen, row.refundedAt, row.feeFen, row.status, row.result]);
}

async function processCsvRun(env: WorkerEnv, run: RunRecord): Promise<{ totals: Record<string, unknown>; coverage: Record<string, unknown> }> {
	const record = await queryOne<ImportRecord>(env.DB, `SELECT * FROM reconciliation_imports WHERE id=?`, [run.import_id]);
	if (!record) fail("IMPORT_NOT_FOUND", "对账导入不存在", 404);
	if (sha256(canonical(record.rows_json || [])) !== record.rows_digest) fail("IMPORT_DIGEST_MISMATCH", "导入数据摘要不一致", 409);
	const rows = record.rows_json || [];
	const seenTradeNos = new Set<string>();
	const seenOutTradeNos = new Set<string>();
	let receivedFen = 0; let refundFen = 0; let feeFen = 0; let feeUnknownRows = 0; let refundUnknownRows = 0;
	let matchedRows = 0; let caseRows = 0; let localOnly = 0; let localTransactions = 0;
	const caseIds = new Set<string>();
	for (const row of rows) {
		seenTradeNos.add(row.tradeNo); seenOutTradeNos.add(row.outTradeNo);
		let result = "MATCHED";
		if (row.status === "1") {
			receivedFen += row.moneyFen;
			if (row.refundMoneyFen !== null) refundFen += row.refundMoneyFen; else refundUnknownRows += 1;
			if (row.feeFen !== null) feeFen += row.feeFen; else feeUnknownRows += 1;
		}
		const tx = await queryOne<{ id: string; order_id: string; attempt_id: string; trade_no: string; amount_fen: number; paid_at: string; time_source: string; is_primary: boolean }>(env.DB, `SELECT id,order_id,attempt_id,trade_no,amount_fen,paid_at,time_source,is_primary FROM payment_transactions WHERE environment=? AND merchant_ref=? AND trade_no=?`, [run.environment, run.merchant_ref, row.tradeNo]);
		const attemptInfo = await queryOne<{ id: string; order_id: string; pay_type: string; amount_fen: number }>(env.DB, `SELECT a.id,a.order_id,o.pay_type,o.amount_fen FROM payment_attempts a JOIN billing_orders o ON o.id=a.order_id WHERE a.out_trade_no=? AND o.environment=? AND o.merchant_ref=?`, [row.outTradeNo, run.environment, run.merchant_ref]);
		if (row.status === "1") {
			if (tx) {
				const txAttempt = await queryOne<{ out_trade_no: string }>(env.DB, `SELECT out_trade_no FROM payment_attempts WHERE id=?`, [tx.attempt_id]);
				const txOrder = await queryOne<{ pay_type: string }>(env.DB, `SELECT pay_type FROM billing_orders WHERE id=?`, [tx.order_id]);
				if (txAttempt?.out_trade_no !== row.outTradeNo || txOrder?.pay_type !== row.type || tx.amount_fen !== row.moneyFen) {
					result = "CASE_OPEN"; caseRows += 1;
					caseIds.add(await upsertCase(env, { caseKey: `mismatch:${run.merchant_ref}:${row.tradeNo}`, kind: "CHANNEL_LOCAL_MISMATCH", objectRef: row.tradeNo, orderId: tx.order_id, deltaFen: row.moneyFen - tx.amount_fen }, run.id, { rowNo: row.rowNo, tradeNo: row.tradeNo, outTradeNo: row.outTradeNo, channelAmountFen: row.moneyFen, localAmountFen: tx.amount_fen, channelType: row.type, localType: txOrder?.pay_type || null }));
				} else if (tx.time_source !== "LOCAL_CONFIRMED" && Date.parse(tx.paid_at) !== Date.parse(row.paidAt!)) {
					result = "CASE_OPEN"; caseRows += 1;
					caseIds.add(await upsertCase(env, { caseKey: `time_mismatch:${run.merchant_ref}:${row.tradeNo}`, kind: "CHANNEL_LOCAL_TIME_MISMATCH", objectRef: row.tradeNo, orderId: tx.order_id }, run.id, { rowNo: row.rowNo, channelPaidAt: row.paidAt, localPaidAt: tx.paid_at }));
				}
				if (row.refundMoneyFen !== null && row.refundMoneyFen > 0) {
					const localRefund = await queryOne<{ n: number }>(env.DB, `SELECT COALESCE(SUM(amount_fen),0)::bigint AS n FROM billing_refunds WHERE transaction_id=? AND state='REFUNDED'`, [tx.id]);
					const localRefundFen = Number(localRefund?.n || 0);
					if (localRefundFen !== row.refundMoneyFen) {
						result = "CASE_OPEN"; caseRows += 1;
						caseIds.add(await upsertCase(env, { caseKey: `refund_mismatch:${run.merchant_ref}:${row.tradeNo}`, kind: "REFUND_MISMATCH", objectRef: row.tradeNo, orderId: tx.order_id, deltaFen: row.refundMoneyFen - localRefundFen }, run.id, { rowNo: row.rowNo, channelRefundFen: row.refundMoneyFen, localRefundFen }));
					}
				}
			} else if (attemptInfo && attemptInfo.amount_fen === row.moneyFen && attemptInfo.pay_type === row.type) {
				const localPrimary = await queryOne<{ trade_no: string }>(env.DB, `SELECT trade_no FROM payment_transactions WHERE order_id=? AND is_primary=true`, [attemptInfo.order_id]);
				result = "CASE_OPEN"; caseRows += 1;
				caseIds.add(await upsertCase(env, { caseKey: localPrimary ? `trade_no_mismatch:${run.merchant_ref}:${row.tradeNo}` : `channel_only:${run.merchant_ref}:${row.tradeNo}`, kind: localPrimary ? "TRADE_NO_MISMATCH" : "CHANNEL_ONLY_PAID", objectRef: row.tradeNo, orderId: attemptInfo.order_id, deltaFen: row.moneyFen, deltaCredits: row.moneyFen * 100 }, run.id, { rowNo: row.rowNo, tradeNo: row.tradeNo, outTradeNo: row.outTradeNo, localTradeNo: localPrimary?.trade_no || null, amountFen: row.moneyFen }));
			} else {
				result = "CASE_OPEN"; caseRows += 1;
				caseIds.add(await upsertCase(env, { caseKey: `unclaimed:${run.merchant_ref}:${row.tradeNo}`, kind: "UNCLAIMED_CHANNEL_PAYMENT", objectRef: row.tradeNo, deltaFen: row.moneyFen, deltaCredits: row.moneyFen * 100 }, run.id, { rowNo: row.rowNo, tradeNo: row.tradeNo, outTradeNo: row.outTradeNo, amountFen: row.moneyFen, type: row.type }));
			}
		} else if (tx) {
			result = "CASE_OPEN"; caseRows += 1;
			caseIds.add(await upsertCase(env, { caseKey: `channel_unpaid_local_paid:${run.merchant_ref}:${row.tradeNo}`, kind: "CHANNEL_UNPAID_LOCAL_PAID", objectRef: row.tradeNo, orderId: tx.order_id, deltaFen: row.moneyFen }, run.id, { rowNo: row.rowNo, tradeNo: row.tradeNo, outTradeNo: row.outTradeNo }));
		} else {
			result = "UNPAID_ROW";
		}
		if (result === "MATCHED") matchedRows += 1;
		await insertRunRow(env.DB, run.id, { rowNo: row.rowNo, outTradeNo: row.outTradeNo, tradeNo: row.tradeNo, amountFen: row.moneyFen, paidAt: row.paidAt, payType: row.type, refundFen: row.refundMoneyFen, refundedAt: row.refundedAt, feeFen: row.feeFen, status: row.status === "1" ? "CHANNEL_PAID" : "CHANNEL_UNPAID", result });
	}
	const localTxs = await queryAll<{ id: string; order_id: string; attempt_id: string; trade_no: string; amount_fen: number; is_primary: boolean; paid_at: string; out_trade_no: string }>(env.DB, `SELECT t.id,t.order_id,t.attempt_id,t.trade_no,t.amount_fen,t.is_primary,t.paid_at,a.out_trade_no FROM payment_transactions t LEFT JOIN payment_attempts a ON a.id=t.attempt_id WHERE t.environment=? AND t.merchant_ref=? AND t.confirmed_at >= ?::timestamptz AND t.confirmed_at < ?::timestamptz`, [run.environment, run.merchant_ref, run.starts_at, run.ends_at]);
	localTransactions = localTxs.length;
	for (const tx of localTxs) {
		if (seenTradeNos.has(tx.trade_no) || (tx.out_trade_no && seenOutTradeNos.has(tx.out_trade_no))) continue;
		localOnly += 1;
		const caseId = await upsertCase(env, { caseKey: `local_only:${run.merchant_ref}:${tx.trade_no}`, kind: "LOCAL_ONLY_UNRECORDED", objectRef: tx.trade_no, orderId: tx.order_id, deltaFen: tx.amount_fen }, run.id, { localTradeNo: tx.trade_no, localOutTradeNo: tx.out_trade_no, amountFen: tx.amount_fen, isPrimary: tx.is_primary, paidAt: tx.paid_at });
		caseIds.add(caseId);
		if (!seenTradeNos.has(tx.trade_no)) caseRows += 1;
	}
	const feeComplete = feeUnknownRows === 0;
	const refundComplete = refundUnknownRows === 0;
	const totals = {
		rows: rows.length, validRows: rows.length, matchedRows, caseRows, cases: caseIds.size,
		localTransactions, localOnly, receivedFen, refundFen, feeFen,
		netFen: feeComplete && refundComplete ? receivedFen - refundFen - feeFen : null,
		feeUnknownRows, refundUnknownRows, feeComplete, refundComplete,
	};
	const coverage = { csvComplete: true, queryComplete: null, feeComplete, refundComplete, localTransactions, localOnly };
	return { totals, coverage };
}

async function processQueryRun(env: WorkerEnv, run: RunRecord, gateway: PaymentGateway): Promise<{ totals: Record<string, unknown>; coverage: Record<string, unknown> }> {
	const filters = (run.totals as { filters?: { states?: string[] | null; types?: string[] | null } }).filters || {};
	const orders = await queryAll<Order>(env.DB, `SELECT * FROM billing_orders WHERE environment=? AND merchant_ref=? AND created_at >= ?::timestamptz AND created_at < ?::timestamptz AND (?::text[] IS NULL OR pay_state = ANY(?::text[])) AND (?::text[] IS NULL OR pay_type = ANY(?::text[])) ORDER BY created_at ASC`, [run.environment, run.merchant_ref, run.starts_at, run.ends_at, filters.states || null, filters.states || null, filters.types || null, filters.types || null]);
	let rowNo = 0; let matchedRows = 0; let caseRows = 0; let unknownRows = 0; let observedPaidFen = 0; let localPaidFen = 0;
	const caseIds = new Set<string>();
	const cfgCache = new Map<number, Awaited<ReturnType<typeof originalConfig>>>();
	const c = { env } as unknown as AppContext;
	for (const o of orders) {
		const attempts = await queryAll<Attempt>(env.DB, `SELECT * FROM payment_attempts WHERE order_id=? ORDER BY created_at ASC,id ASC`, [o.id]);
		for (const attempt of attempts) {
			rowNo += 1;
			if (!cfgCache.has(o.config_version)) cfgCache.set(o.config_version, await originalConfig(c, o));
			const cfg = cfgCache.get(o.config_version)!;
			const result = await gateway.query(cfg.values.pid, cfg.key, { out_trade_no: attempt.out_trade_no });
			const primaryTx = await queryOne<{ id: string; trade_no: string; amount_fen: number }>(env.DB, `SELECT id,trade_no,amount_fen FROM payment_transactions WHERE order_id=? AND is_primary=true`, [o.id]);
			if (primaryTx) localPaidFen += primaryTx.amount_fen;
			if (result.outcome !== "RESPONSE") {
				unknownRows += 1;
				await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: attempt.expected_trade_no, amountFen: null, paidAt: null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: `UNKNOWN_${result.safeCode}`, result: "UNAVAILABLE" });
				// 本地已确认收款但渠道不可达时保留差异线索。
				if (primaryTx) {
					caseIds.add(await upsertCase(env, { caseKey: `query_unavailable:${run.merchant_ref}:${primaryTx.trade_no}`, kind: "QUERY_UNAVAILABLE", objectRef: primaryTx.trade_no, orderId: o.id }, run.id, { outTradeNo: attempt.out_trade_no, localTradeNo: primaryTx.trade_no, safeCode: result.safeCode }));
				}
				continue;
			}
			const code = protocolEnum(result.data.code);
			const status = protocolEnum(result.data.status);
			if (code === 1 && status === 1) {
				observedPaidFen += o.amount_fen;
				const plan = planQueryPaid(o, attempt, cfg, result.data);
				if (plan.conflict) {
					caseRows += 1;
					caseIds.add(await upsertCase(env, { caseKey: `query_conflict:${run.merchant_ref}:${attempt.out_trade_no}`, kind: "QUERY_CONFLICT", objectRef: attempt.out_trade_no, orderId: o.id }, run.id, { outTradeNo: attempt.out_trade_no, localTradeNo: primaryTx?.trade_no || null, reason: plan.reason || "CONFLICT" }));
					await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: attempt.expected_trade_no, amountFen: o.amount_fen, paidAt: null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_PAID", result: "CASE_OPEN" });
				} else if (plan.paid && plan.tradeNo) {
					if (primaryTx && primaryTx.trade_no === plan.tradeNo && (primaryTx.amount_fen === o.amount_fen)) {
						matchedRows += 1;
						await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: plan.tradeNo, amountFen: primaryTx.amount_fen, paidAt: plan.paidAt || null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_PAID", result: "MATCHED" });
					} else {
						caseRows += 1;
						caseIds.add(await upsertCase(env, { caseKey: primaryTx ? `trade_no_mismatch:${run.merchant_ref}:${plan.tradeNo}` : `channel_only:${run.merchant_ref}:${plan.tradeNo}`, kind: primaryTx ? "TRADE_NO_MISMATCH" : "CHANNEL_ONLY_PAID", objectRef: plan.tradeNo, orderId: o.id, deltaFen: o.amount_fen, deltaCredits: o.amount_fen * 100 }, run.id, { outTradeNo: attempt.out_trade_no, channelTradeNo: plan.tradeNo, localTradeNo: primaryTx?.trade_no || null, amountFen: o.amount_fen }));
						await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: plan.tradeNo, amountFen: o.amount_fen, paidAt: plan.paidAt || null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_PAID", result: "CASE_OPEN" });
					}
				} else {
					caseRows += 1;
					caseIds.add(await upsertCase(env, { caseKey: `query_invalid:${run.merchant_ref}:${attempt.out_trade_no}`, kind: "QUERY_CONFLICT", objectRef: attempt.out_trade_no, orderId: o.id }, run.id, { outTradeNo: attempt.out_trade_no, reason: "INVALID_PAID_DATA" }));
					await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: attempt.expected_trade_no, amountFen: o.amount_fen, paidAt: null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_PAID", result: "CASE_OPEN" });
				}
			} else if (code === 1 && status === 0) {
				if (primaryTx) {
					caseRows += 1;
					caseIds.add(await upsertCase(env, { caseKey: `channel_unpaid_local_paid:${run.merchant_ref}:${primaryTx.trade_no}`, kind: "CHANNEL_UNPAID_LOCAL_PAID", objectRef: primaryTx.trade_no, orderId: o.id }, run.id, { outTradeNo: attempt.out_trade_no, localTradeNo: primaryTx.trade_no }));
					await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: primaryTx.trade_no, amountFen: primaryTx.amount_fen, paidAt: null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_UNPAID", result: "CASE_OPEN" });
				} else {
					matchedRows += 1;
					await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: attempt.expected_trade_no, amountFen: o.amount_fen, paidAt: null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_UNPAID", result: "MATCHED" });
				}
			} else if (status === 1 && code !== 1) {
				unknownRows += 1;
				await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: attempt.expected_trade_no, amountFen: null, paidAt: null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_UNKNOWN", result: "UNAVAILABLE" });
			} else {
				unknownRows += 1;
				await insertRunRow(env.DB, run.id, { rowNo, outTradeNo: attempt.out_trade_no, tradeNo: attempt.expected_trade_no, amountFen: null, paidAt: null, payType: o.pay_type, refundFen: null, refundedAt: null, feeFen: null, status: "QUERY_REJECTED", result: "UNAVAILABLE" });
			}
		}
	}
	const totals = { rows: rowNo, matchedRows, caseRows, cases: caseIds.size, unknownRows, observedPaidFen, localPaidFen, netFen: null };
	const coverage = { queryComplete: unknownRows === 0, csvComplete: null, attempts: rowNo, matchedRows, cases: caseIds.size, unknownRows };
	return { totals, coverage };
}

async function claimRun(env: WorkerEnv): Promise<RunRecord | null> {
	return await env.DB.$transaction(async tx => {
		const row = await queryOne<RunRecord>(tx, `SELECT * FROM reconciliation_runs WHERE state='QUEUED' AND (lease_until IS NULL OR lease_until <= now()) ORDER BY created_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`);
		if (!row) return null;
		await execute(tx, `UPDATE reconciliation_runs SET state='RUNNING',lease_until=now()+interval '5 minutes',attempts=attempts+1 WHERE id=?`, [row.id]);
		return row;
	});
}

export async function processReconciliationRun(env: WorkerEnv, runId: string, gateway: PaymentGateway = new ZpayGateway()): Promise<RunRecord> {
	const run = await queryOne<RunRecord>(env.DB, `SELECT * FROM reconciliation_runs WHERE id=?`, [runId]);
	if (!run) fail("RUN_NOT_FOUND", "对账任务不存在", 404);
	try {
		const outcome = run.mode === "CSV" ? await processCsvRun(env, run) : await processQueryRun(env, run, gateway);
		await execute(env.DB, `UPDATE reconciliation_runs SET state='COMPLETED',totals=?::jsonb,coverage=?::jsonb,completed_at=now(),lease_until=NULL WHERE id=?`, [canonical(outcome.totals), canonical(outcome.coverage), runId]);
	} catch (err) {
		const code = err instanceof Error && "code" in err && typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : "RECONCILIATION_FAILED";
		await execute(env.DB, `UPDATE reconciliation_runs SET state='FAILED',coverage=?::jsonb,lease_until=NULL,completed_at=now() WHERE id=?`, [canonical({ ...(run.coverage || {}), errorCode: code }), runId]);
		throw err;
	}
	return (await queryOne<RunRecord>(env.DB, `SELECT * FROM reconciliation_runs WHERE id=?`, [run.id]))!;
}

export async function processReconciliationRuns(env: WorkerEnv, options?: { gateway?: PaymentGateway; limit?: number }): Promise<{ processed: number; failed: number }> {
	const gateway = options?.gateway || new ZpayGateway();
	const limit = Math.max(1, Math.min(20, options?.limit ?? 5));
	let processed = 0; let failed = 0;
	for (let i = 0; i < limit; i += 1) {
		const run = await claimRun(env);
		if (!run) break;
		try { await processReconciliationRun(env, run.id, gateway); processed += 1; }
		catch { failed += 1; }
	}
	// 清理已完成的对账出箱提示。
	await execute(env.DB, `UPDATE business_outbox SET state='DONE' WHERE kind='reconciliation_run' AND state='PENDING' AND EXISTS (SELECT 1 FROM reconciliation_runs r WHERE r.id=object_id AND r.state IN ('COMPLETED','FAILED'))`).catch(() => undefined);
	return { processed, failed };
}

export async function listReconciliationRuns(c: AppContext) {
	const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 20));
	const cursor = c.req.query("cursor") || "";
	const rows = await queryAll<RunRecord>(c.env.DB, `SELECT * FROM reconciliation_runs WHERE (?='' OR id<?) ORDER BY created_at DESC,id DESC LIMIT ?`, [cursor, cursor, limit]);
	return { items: rows.map(r => ({ id: r.id, merchantRef: r.merchant_ref, mode: r.mode, importId: r.import_id, previousId: r.previous_id, environment: r.environment, startsAt: r.starts_at, endsAt: r.ends_at, state: r.state, totals: r.totals, coverage: r.coverage, attempts: r.attempts, createdAt: r.created_at, completedAt: r.completed_at })), nextCursor: rows.length === limit ? rows.at(-1)?.id : null };
}

export async function getReconciliationRun(c: AppContext, id: string) {
	const run = await queryOne<RunRecord>(c.env.DB, `SELECT * FROM reconciliation_runs WHERE id=?`, [id]);
	if (!run) fail("RUN_NOT_FOUND", "对账任务不存在", 404);
	const rows = await queryAll<Record<string, unknown>>(c.env.DB, `SELECT row_no,out_trade_no,trade_no,amount_fen,paid_at,pay_type,refund_fen,refunded_at,fee_fen,status,result FROM reconciliation_rows WHERE run_id=? ORDER BY row_no LIMIT 200`, [id]);
	const findings = await queryAll<{ case_id: string; case_key: string; kind: string; object_ref: string; order_id: string | null; state: string; delta_fen: number | null; observed: unknown }>(c.env.DB, `SELECT f.case_id,c.case_key,c.kind,c.object_ref,c.order_id,c.state,c.delta_fen,f.observed FROM reconciliation_findings f JOIN reconciliation_cases c ON c.id=f.case_id WHERE f.run_id=? ORDER BY c.updated_at DESC LIMIT 200`, [id]);
	const settlements = await queryAll<Record<string, unknown>>(c.env.DB, `SELECT id,batch_ref,credited_at,net_fen,evidence_ref,created_at FROM settlement_records WHERE run_id=? ORDER BY created_at ASC`, [id]);
	return { run: { id: run.id, merchantRef: run.merchant_ref, mode: run.mode, importId: run.import_id, previousId: run.previous_id, environment: run.environment, startsAt: run.starts_at, endsAt: run.ends_at, state: run.state, totals: run.totals, coverage: run.coverage, createdAt: run.created_at, completedAt: run.completed_at }, rows: rows.map(r => ({ rowNo: r.row_no, outTradeNo: maskIdentifier(String(r.out_trade_no || "")), tradeNo: maskIdentifier(String(r.trade_no || "")), amountFen: r.amount_fen, paidAt: r.paid_at, payType: r.pay_type, refundFen: r.refund_fen, refundedAt: r.refunded_at, feeFen: r.fee_fen, status: r.status, result: r.result })), findings: findings.map(f => ({ caseId: f.case_id, caseKey: f.case_key, kind: f.kind, objectRef: f.object_ref, orderId: f.order_id, state: f.state, deltaFen: f.delta_fen, observed: f.observed })), settlements };
}

export const settlementSchema = z.object({ batchRef: z.string().trim().min(1).max(120), creditedAt: z.string().min(1).max(64), netFen: z.number().int().min(-2_147_483_648).max(2_147_483_647), evidenceRef: z.string().trim().min(1).max(300) }).strict();

export async function recordSettlement(c: AppContext, runId: string, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const fields = { batchRef: body.batchRef, creditedAt: body.creditedAt, netFen: body.netFen, evidenceRef: body.evidenceRef };
	const parsed = settlementSchema.safeParse(fields);
	if (!parsed.success) fail("SETTLEMENT_INVALID", "结算参数无效", 422);
	const payload = parsed.data;
	const creditedMs = Date.parse(payload.creditedAt);
	if (!Number.isFinite(creditedMs)) fail("SETTLEMENT_INVALID", "到账时间无效", 422);
	return await c.env.DB.$transaction(async tx => once(tx, c, "reconciliation.settlement", { runId, ...payload }, async () => {
		const run = await queryOne<RunRecord>(tx, `SELECT * FROM reconciliation_runs WHERE id=?`, [runId]);
		if (!run) fail("RUN_NOT_FOUND", "对账任务不存在", 404);
		confirm(c, "reconciliation.settlement", runId, 0, payload, body as unknown as Confirmation);
		const existing = await queryOne<{ id: string }>(tx, `SELECT id FROM settlement_records WHERE merchant_ref=? AND batch_ref=?`, [run.merchant_ref, payload.batchRef]);
		if (existing) fail("SETTLEMENT_EXISTS", "该结算批次已登记", 409);
		const expectedNetFen = typeof (run.totals as { netFen?: unknown }).netFen === "number" ? (run.totals as { netFen: number }).netFen : null;
		const differenceFen = expectedNetFen === null ? null : payload.netFen - expectedNetFen;
		const id = crypto.randomUUID();
		await execute(tx, `INSERT INTO settlement_records(id,run_id,merchant_ref,batch_ref,credited_at,net_fen,evidence_ref) VALUES(?,?,?,?,?::timestamptz,?,?)`, [id, runId, run.merchant_ref, payload.batchRef, new Date(creditedMs).toISOString(), payload.netFen, payload.evidenceRef]);
		await audit(tx, c, "reconciliation.settlement", runId, String(body.reason || "").trim() || "登记银行结算", { expectedNetFen }, { id, batchRef: payload.batchRef, netFen: payload.netFen, differenceFen, evidenceRef: payload.evidenceRef });
		return { id, runId, merchantRef: run.merchant_ref, batchRef: payload.batchRef, creditedAt: new Date(creditedMs).toISOString(), netFen: payload.netFen, expectedNetFen, differenceFen, status: differenceFen === null ? "UNVERIFIED" : differenceFen === 0 ? "MATCHED" : "DIFFERENCE", evidenceRef: payload.evidenceRef };
	}));
}

export async function listReconciliationCases(c: AppContext) {
	const q = c.req.query();
	const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
	const where = ["1=1"]; const bind: unknown[] = [];
	if (q.type || q.kind) { where.push("c.kind=?"); bind.push(q.type || q.kind); }
	if (q.state) { where.push("c.state=?"); bind.push(q.state); }
	if (q.runId) { where.push("EXISTS (SELECT 1 FROM reconciliation_findings f WHERE f.case_id=c.id AND f.run_id=?)"); bind.push(q.runId); }
	if (q.cursor) { where.push("c.id < ?"); bind.push(q.cursor); }
	bind.push(limit);
	const rows = await queryAll<CaseRecord>(c.env.DB, `SELECT c.* FROM reconciliation_cases c WHERE ${where.join(" AND ")} ORDER BY c.updated_at DESC,c.id DESC LIMIT ?`, bind);
	return { items: rows.map(caseDto), nextCursor: rows.length === limit ? rows.at(-1)?.id : null };
}

function caseDto(row: CaseRecord) {
	return { id: row.id, caseKey: row.case_key, kind: row.kind, objectRef: row.object_ref, orderId: row.order_id, state: row.state, deltaFen: row.delta_fen, deltaCredits: row.delta_credits, evidenceRef: row.evidence_ref, revision: row.revision, updatedAt: row.updated_at, createdAt: row.created_at, actions: EDITABLE_CASE_ACTIONS };
}

export async function getReconciliationCase(c: AppContext, id: string) {
	const row = await queryOne<CaseRecord>(c.env.DB, `SELECT * FROM reconciliation_cases WHERE id=?`, [id]);
	if (!row) fail("CASE_NOT_FOUND", "差异案件不存在", 404);
	const findings = await queryAll<{ run_id: string; observed: unknown; created_at: string }>(c.env.DB, `SELECT f.run_id,f.observed,r.created_at FROM reconciliation_findings f JOIN reconciliation_runs r ON r.id=f.run_id WHERE f.case_id=? ORDER BY r.created_at DESC LIMIT 50`, [id]);
	const logs = await queryAll<Record<string, unknown>>(c.env.DB, `SELECT id,occurred_at,action,before_safe,after_safe,reason,result FROM admin_audit_logs WHERE object_id=? ORDER BY occurred_at ASC,id ASC`, [id]);
	return { case: caseDto(row), findings: findings.map(f => ({ runId: f.run_id, observed: f.observed, createdAt: f.created_at })), timeline: logs.map(l => ({ id: l.id, at: l.occurred_at, action: l.action, before: l.before_safe, after: l.after_safe, reason: l.reason, result: l.result })) };
}

export const caseActionSchema = z.object({ action: z.enum(EDITABLE_CASE_ACTIONS), evidenceRef: z.string().trim().max(300).default("") }).strict();

export async function applyCaseAction(c: AppContext, id: string, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const payloadInput = { action: body.action, evidenceRef: typeof body.evidenceRef === "string" ? body.evidenceRef.trim() : "" };
	const parsed = caseActionSchema.safeParse(payloadInput);
	if (!parsed.success) fail("CASE_ACTION_INVALID", "差异处置动作无效", 422);
	const payload = parsed.data;
	return await c.env.DB.$transaction(async tx => once(tx, c, "case.action", { caseId: id, ...payload }, async () => {
		const existing = await queryOne<CaseRecord>(tx, `SELECT * FROM reconciliation_cases WHERE id=?`, [id]);
		if (!existing) fail("CASE_NOT_FOUND", "差异案件不存在", 404);
		const row = await queryOne<CaseRecord>(tx, `SELECT * FROM reconciliation_cases WHERE id=? FOR UPDATE`, [id]);
		confirm(c, "case.action", id, row!.revision, payload, body as unknown as Confirmation);
		let nextState = row!.state;
		const evidenceRef = payload.evidenceRef || row!.evidence_ref;
		if (payload.action === "VERIFY") {
			if (!row!.order_id) fail("CASE_ORDER_REQUIRED", "案件未关联订单，无法核实支付", 409);
			await execute(tx, `INSERT INTO business_outbox(event_key,kind,object_id,state,payload_json) VALUES(?, 'payment_verify', ?, 'PENDING', ?::jsonb) ON CONFLICT DO NOTHING`, [`verify:case:${row!.id}:${crypto.randomUUID()}`, row!.order_id!, canonical({ orderId: row!.order_id, source: "CASE" })]);
			nextState = "INVESTIGATING";
		} else if (payload.action === "RETRY_GRANT") {
			if (!row!.order_id) fail("CASE_ORDER_REQUIRED", "案件未关联订单，无法重试发分", 409);
			const o = await queryOne<{ id: string; fulfillment_state: string; pay_state: string }>(tx, `SELECT id,fulfillment_state,pay_state FROM billing_orders WHERE id=? FOR UPDATE`, [row!.order_id]);
			if (!o || o.pay_state !== "PAID") fail("ORDER_NOT_PAID", "关联订单未支付", 409);
			if (o.fulfillment_state !== "ERROR") fail("FULFILLMENT_NOT_RETRYABLE", "仅失败待重试的履约可重试", 409);
			await execute(tx, `UPDATE order_fulfillments SET state='PENDING',attempts=0,next_run_at=now(),safe_code=NULL WHERE order_id=? AND state IN ('ERROR','PENDING')`, [o.id]);
			await execute(tx, `UPDATE billing_orders SET fulfillment_state='PENDING',revision=revision+1 WHERE id=?`, [o.id]);
			nextState = "INVESTIGATING";
		} else if (payload.action === "OPEN_REFUND") {
			if (!row!.order_id) fail("CASE_ORDER_REQUIRED", "案件未关联订单，无法创建退款申请", 409);
			const o = await queryOne<Order>(tx, `SELECT * FROM billing_orders WHERE id=? FOR UPDATE`, [row!.order_id]);
			if (!o) fail("ORDER_NOT_FOUND", "关联订单不存在", 404);
			const transaction = await queryOne<{ id: string; amount_fen: number }>(tx, `SELECT id,amount_fen FROM payment_transactions WHERE order_id=? AND is_primary=true FOR UPDATE`, [o.id]);
			if (!transaction) fail("TRANSACTION_NOT_FOUND", "未找到主收款记录", 409);
			const active = await queryOne<{ id: string }>(tx, `SELECT id FROM billing_refunds WHERE transaction_id=? AND state IN ('REQUESTED','HELD','REFUND_SUBMITTING','REFUND_UNKNOWN','REFUNDED')`, [transaction.id]);
			if (active) fail("REFUND_ALREADY_EXISTS", "该订单已有有效退款记录", 409);
			const refundId = crypto.randomUUID();
			const refundNo = `RF${crypto.randomUUID().replace(/-/g, "").slice(0, 26).toUpperCase()}`;
			await execute(tx, `INSERT INTO billing_refunds(id,refund_no,transaction_id,amount_fen,request_key,reason,state) VALUES(?,?,?,?,?,?,'REQUESTED')`, [refundId, refundNo, transaction.id, transaction.amount_fen, `case:${row!.id}:${crypto.randomUUID()}`, String(body.reason || "").trim() || "差异案件建单退款"]);
			await execute(tx, `UPDATE billing_orders SET refund_state='REQUESTED',revision=revision+1 WHERE id=?`, [o.id]);
			nextState = "INVESTIGATING";
		} else if (payload.action === "RECORD_EXTERNAL_REFUND") {
			if (!payload.evidenceRef) fail("EVIDENCE_REQUIRED", "登记账外退款必须填写商户终态凭据", 422);
			nextState = "RESOLVED";
		} else if (payload.action === "ADD_EVIDENCE") {
			if (!payload.evidenceRef) fail("EVIDENCE_REQUIRED", "补充证据需要凭据引用", 422);
			if (row!.state === "OPEN") nextState = "INVESTIGATING";
		} else if (payload.action === "RECHECK") {
			if (!payload.evidenceRef) fail("EVIDENCE_REQUIRED", "复核确认需要凭据引用", 422);
			nextState = "RECHECKED";
		}
		await execute(tx, `UPDATE reconciliation_cases SET state=?,evidence_ref=?,revision=revision+1,updated_at=now() WHERE id=?`, [nextState, evidenceRef, id]);
		await audit(tx, c, `case.${payload.action.toLowerCase()}`, id, String(body.reason || "").trim(), { state: row!.state, evidenceRef: row!.evidence_ref }, { state: nextState, evidenceRef, action: payload.action });
		const updated = (await queryOne<CaseRecord>(tx, `SELECT * FROM reconciliation_cases WHERE id=?`, [id]))!;
		return { case: caseDto(updated) };
	}));
}

export async function getMetricsOverview(c: AppContext) {
	const q = c.req.query();
	const toMs = q.to ? Date.parse(q.to) : Date.now();
	const fromMs = q.from ? Date.parse(q.from) : toMs - 7 * 86_400_000;
	if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) fail("RANGE_INVALID", "统计时间范围无效", 422);
	const from = new Date(fromMs).toISOString(); const to = new Date(toMs).toISOString();
	const timezone = String(q.tz || "Asia/Shanghai");
	const envName = String(q.environment || environment(c.env));
	const sum = async (sql: string, bind: unknown[]) => Number((await queryOne<{ n: string | number | null }>(c.env.DB, sql, bind))?.n || 0);
	const [gmvFen, receivedFen, duplicateFen, paidOrders, ordersCreated, refundedFen, refundCount, creditsGranted, creditsSpent, pendingCases, lastReconciledAt] = await Promise.all([
		sum(`SELECT COALESCE(SUM(amount_fen),0)::bigint AS n FROM payment_transactions WHERE environment=? AND is_primary=true AND paid_at >= ?::timestamptz AND paid_at < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT COALESCE(SUM(amount_fen),0)::bigint AS n FROM payment_transactions WHERE environment=? AND paid_at >= ?::timestamptz AND paid_at < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT COALESCE(SUM(amount_fen),0)::bigint AS n FROM payment_transactions WHERE environment=? AND is_primary=false AND paid_at >= ?::timestamptz AND paid_at < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT count(DISTINCT order_id)::int AS n FROM payment_transactions WHERE environment=? AND is_primary=true AND paid_at >= ?::timestamptz AND paid_at < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT count(*)::int AS n FROM billing_orders WHERE environment=? AND created_at >= ?::timestamptz AND created_at < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT COALESCE(SUM(b.amount_fen),0)::bigint AS n FROM billing_refunds b JOIN payment_transactions t ON t.id=b.transaction_id WHERE t.environment=? AND b.state='REFUNDED' AND COALESCE(b.confirmed_at,b.checked_at) >= ?::timestamptz AND COALESCE(b.confirmed_at,b.checked_at) < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT count(*)::int AS n FROM billing_refunds b JOIN payment_transactions t ON t.id=b.transaction_id WHERE t.environment=? AND b.state='REFUNDED' AND COALESCE(b.confirmed_at,b.checked_at) >= ?::timestamptz AND COALESCE(b.confirmed_at,b.checked_at) < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT COALESCE(SUM(f.credits),0)::bigint AS n FROM order_fulfillments f JOIN billing_orders o ON o.id=f.order_id WHERE o.environment=? AND f.state='FULFILLED' AND o.credited_at >= ?::timestamptz AND o.credited_at < ?::timestamptz`, [envName, from, to]),
		sum(`SELECT COALESCE(SUM(amount),0)::bigint AS n FROM team_credit_ledger WHERE entry_type='deduct' AND COALESCE(task_kind,'') NOT IN ('payment_refund','admin_adjustment') AND created_at::timestamptz >= ?::timestamptz AND created_at::timestamptz < ?::timestamptz`, [from, to]),
		sum(`SELECT count(*)::int AS n FROM reconciliation_cases WHERE state IN ('OPEN','INVESTIGATING')`, []),
		queryOne<{ at: string | null }>(c.env.DB, `SELECT max(COALESCE(completed_at,created_at)) AS at FROM reconciliation_runs WHERE state='COMPLETED'`),
	]);
	const pendingByTypeRows = await queryAll<{ kind: string; n: number }>(c.env.DB, `SELECT kind,count(*)::int AS n FROM reconciliation_cases WHERE state IN ('OPEN','INVESTIGATING') GROUP BY kind ORDER BY n DESC`);
	const payment = await paymentStatus(c.env.DB, c.env);
	return {
		from, to, timezone, environment: envName,
		gmvFen, receivedFen, duplicateFen, refundedFen, netFen: receivedFen - refundedFen, refundCount,
		ordersCreated, ordersPaid: paidOrders, payConversion: ordersCreated > 0 ? paidOrders / ordersCreated : null,
		creditsGranted, creditsSpent,
		pendingCases, pendingByType: Object.fromEntries(pendingByTypeRows.map(r => [r.kind, r.n])),
		lastReconciledAt: (lastReconciledAt as { at?: string | null } | null)?.at || null,
		paymentStatus: { effectiveEnabled: payment.effectiveEnabled, blockingReasons: payment.blockingReasons },
		coverage: { visitors: false, fee: null, cost: null },
	};
}

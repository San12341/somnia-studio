import { Hono } from "hono";
import type { AppContext, AppEnv } from "../../types";
import { execute, queryAll, queryOne } from "../../db/db";
import { audit, confirm, fail, once, type Confirmation } from "./security";
import { environment } from "./secrets";

export const contentAdminRouter = new Hono<AppEnv>();

contentAdminRouter.get("/moderation-cases", async (c) => {
	const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 20));
	const rows = await queryAll<{ id: string; object_type: string; object_id: string; object_version: string; state: string; public_reason: string | null; evidence_ref: string | null; revision: number; updated_at: string }>(c.env.DB, `SELECT id,object_type,object_id,object_version,state,public_reason,evidence_ref,revision,updated_at FROM moderation_cases ORDER BY updated_at DESC,id DESC LIMIT ?`, [limit]);
	return c.json({ items: rows.map(r => ({ id: r.id, objectType: r.object_type, objectId: r.object_id, objectVersion: r.object_version, state: r.state, publicReason: r.public_reason, evidenceRef: r.evidence_ref, revision: r.revision, updatedAt: r.updated_at })), nextCursor: null });
});

export async function applyEmergencyTakedown(c: AppContext, raw: unknown) {
	const body = (raw || {}) as Record<string, unknown>;
	const objectType = String(body.objectType || "project");
	const objectId = String(body.objectId || "").trim();
	if (objectType !== "project" || !objectId) fail("OBJECT_INVALID", "仅支持作品项目紧急下架", 422);
	const payload = { objectType, objectId };
	return await c.env.DB.$transaction(async tx => once(tx, c, "content.takedown", { objectType, objectId, ...body }, async () => {
		const project = await queryOne<{ id: string; name: string; owner_id: string | null; is_public: number; updated_at: string }>(tx, `SELECT id,name,owner_id,is_public,updated_at FROM projects WHERE id=? FOR UPDATE`, [objectId]);
		if (!project) fail("PROJECT_NOT_FOUND", "作品不存在", 404);
		confirm(c, "content.takedown", objectId, 0, payload, body as unknown as Confirmation);
		const reason = String(body.reason || "").trim();
		const nowIso = new Date().toISOString();
		await execute(tx, `UPDATE projects SET is_public=0,updated_at=? WHERE id=?`, [nowIso, objectId]);
		const caseRow = await queryOne<{ id: string }>(tx, `INSERT INTO moderation_cases(id,object_type,object_id,object_version,state,public_reason,revision,updated_at) VALUES(?,?,?,?,'TAKEDOWN',?,1,now()) ON CONFLICT(object_type,object_id,object_version) DO UPDATE SET state='TAKEDOWN',public_reason=EXCLUDED.public_reason,revision=moderation_cases.revision+1,updated_at=now() RETURNING id`, [crypto.randomUUID(), objectType, objectId, project.updated_at || "v0", reason]);
		const caseId = caseRow!.id;
		let notified = false;
		if (project.owner_id) {
			await execute(tx, `INSERT INTO user_notifications(id,user_id,type,title,body,action_url,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, [`moderation:takedown:${caseId}`, project.owner_id, "moderation_takedown", "作品已下架", `你的作品「${project.name}」已下架：${reason}`, "/", JSON.stringify({ caseId, projectId: objectId, environment: environment(c.env) }), nowIso]);
			notified = true;
		}
		await audit(tx, c, "content.takedown", objectId, reason, { isPublic: project.is_public === 1, name: project.name }, { caseId, isPublic: false, state: "TAKEDOWN", notified });
		return { caseId, objectType, objectId, objectVersion: project.updated_at || "v0", state: "TAKEDOWN", notified };
	}));
}

contentAdminRouter.post("/emergency-takedown", async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	return c.json(await applyEmergencyTakedown(c, body), 201);
});

import { Hono } from "hono";
import { z } from "zod";
import type { AppContext, AppEnv } from "../../types";
import { assertWrite, preview } from "./security";
import { queryOne } from "../../db/db";
import {
	announcementPreview, createAnnouncement, dismissAnnouncement, listAdminAnnouncements, offlineAnnouncement,
	publicAnnouncements, publishAnnouncement, recordAnnouncementEvent, updateAnnouncement, type AnnouncementRow,
} from "./announcements.service";
import { authMiddleware } from "../../middleware/auth";

export const announcementsAdminRouter = new Hono<AppEnv>();
announcementsAdminRouter.get("/", async c => c.json({ items: await listAdminAnnouncements(c), nextCursor: null }));
announcementsAdminRouter.post("/", async c => {
	assertWrite(c);
	return c.json(await createAnnouncement(c, await c.req.json().catch(() => ({}))), 201);
});
announcementsAdminRouter.patch("/:id", async c => {
	assertWrite(c);
	return c.json(await updateAnnouncement(c, c.req.param("id"), await c.req.json().catch(() => ({}))), 201);
});
announcementsAdminRouter.post("/:id/preview", async c => {
	const input = (await c.req.json().catch(() => ({}))) as { version?: number; at?: string; authenticated?: boolean };
	const version = input.version ? Number(input.version) : 0;
	const row = version
		? await queryOne<AnnouncementRow>(c.env.DB, `SELECT * FROM announcements WHERE id=? AND version=?`, [c.req.param("id"), version])
		: await queryOne<AnnouncementRow>(c.env.DB, `SELECT * FROM announcements WHERE id=? ORDER BY version DESC LIMIT 1`, [c.req.param("id")]);
	if (!row) return c.json({ code: "ANNOUNCEMENT_NOT_FOUND", message: "公告不存在" }, 404);
	return c.json(announcementPreview(row, input.at || new Date().toISOString(), input.authenticated === true));
});
announcementsAdminRouter.post("/:id/publish", async c => {
	const input = await c.req.json().catch(() => ({}));
	return c.json(await publishAnnouncement(c, c.req.param("id"), input, input), 202);
});
announcementsAdminRouter.post("/:id/offline", async c => {
	const input = await c.req.json().catch(() => ({}));
	return c.json(await offlineAnnouncement(c, c.req.param("id"), input, input), 202);
});

export const announcementsPublicRouter = new Hono<AppEnv>();
announcementsPublicRouter.get("/", async c => {
	c.header("Cache-Control", "no-store");
	return c.json(await publicAnnouncements(c, c.req.query("position") || undefined));
});
announcementsPublicRouter.post("/:id/events", async c => {
	const input = z.object({ version: z.number().int().positive(), kind: z.enum(["view", "click"]), eventId: z.string().min(8).max(128) }).strict().parse(await c.req.json());
	return c.json(await recordAnnouncementEvent(c, c.req.param("id"), input), 202);
});

export const accountAnnouncementsRouter = new Hono<AppEnv>();
accountAnnouncementsRouter.use("*", authMiddleware);
accountAnnouncementsRouter.post("/:id/dismiss", async c => {
	const input = z.object({ noticeVersion: z.number().int().positive() }).strict().parse(await c.req.json());
	return c.json(await dismissAnnouncement(c, c.get("userId")!, c.req.param("id"), input.noticeVersion));
});
export { preview };
export type { AppContext };

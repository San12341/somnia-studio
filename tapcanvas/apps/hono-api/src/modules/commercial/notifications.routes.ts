import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { assertWrite } from "./security";
import {
	campaignDetail, confirmCampaign, createNotificationTemplate, getUserNotificationPreferences, legacySendNotification,
	listCampaignRecipients, listCampaigns, listTemplates, previewCampaign, processNotificationCampaigns,
	recallUnreadCampaign, retryFailedCampaign, setUserNotificationPreferences, stopCampaign, templatePreview,
} from "./notifications.service";
import { authMiddleware } from "../../middleware/auth";

export const notificationsAdminRouter = new Hono<AppEnv>();
notificationsAdminRouter.get("/notification-templates", async c => c.json({ items: await listTemplates(c), nextCursor: null }));
notificationsAdminRouter.post("/notification-templates", async c => {
	assertWrite(c);
	return c.json(await createNotificationTemplate(c, await c.req.json().catch(() => ({}))), 201);
});
notificationsAdminRouter.post("/notification-templates/:id/preview", async c => c.json(await templatePreview(c, c.req.param("id").split("@")[0], await c.req.json().catch(() => ({})))));
notificationsAdminRouter.post("/notification-campaigns/preview", async c => {
	assertWrite(c);
	return c.json(await previewCampaign(c, await c.req.json().catch(() => ({}))), 201);
});
notificationsAdminRouter.post("/notification-campaigns", async c => {
	const input = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	return c.json(await confirmCampaign(c, input, input as never), 202);
});
notificationsAdminRouter.post("/notification-campaigns/process", async c => {
	assertWrite(c);
	return c.json(await processNotificationCampaigns(c as never, { limitCampaigns: 5, batchesPerCampaign: 20 }));
});
notificationsAdminRouter.get("/notification-campaigns", async c => c.json({ items: await listCampaigns(c, c.req.query("status") || undefined), nextCursor: null }));
notificationsAdminRouter.get("/notification-campaigns/:id", async c => c.json(await campaignDetail(c, c.req.param("id"))));
notificationsAdminRouter.get("/notification-campaigns/:id/recipients", async c => c.json(await listCampaignRecipients(c, c.req.param("id"), { state: c.req.query("state") || undefined, cursor: c.req.query("cursor") || undefined, limit: Number(c.req.query("limit")) || 50 })));
notificationsAdminRouter.post("/notification-campaigns/:id/stop", async c => {
	const input = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	return c.json(await stopCampaign(c, c.req.param("id"), input, input as never), 202);
});
notificationsAdminRouter.post("/notification-campaigns/:id/recall-unread", async c => {
	const input = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	return c.json(await recallUnreadCampaign(c, c.req.param("id"), input, input as never), 202);
});
notificationsAdminRouter.post("/notification-campaigns/:id/retry-failed", async c => {
	const input = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	return c.json(await retryFailedCampaign(c, c.req.param("id"), input, input as never), 202);
});
notificationsAdminRouter.post("/notification-campaigns/legacy-send", async c => {
	assertWrite(c);
	const input = await c.req.json().catch(() => ({}));
	return c.json(await legacySendNotification(c, input), 201);
});

export const notificationPreferencesRouter = new Hono<AppEnv>();
notificationPreferencesRouter.use("*", authMiddleware);
notificationPreferencesRouter.get("/", async c => c.json(await getUserNotificationPreferences(c, c.get("userId")!)));
notificationPreferencesRouter.put("/", async c => c.json(await setUserNotificationPreferences(c, c.get("userId")!, await c.req.json().catch(() => ({})))));

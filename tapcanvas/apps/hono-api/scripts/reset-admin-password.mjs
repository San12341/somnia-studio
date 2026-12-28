#!/usr/bin/env node
/**
 * 重置内置管理员密码并撤销其现有会话。
 * 用法：node scripts/reset-admin-password.mjs '<新密码，至少 8 位>'
 * 用户名取 TAPCANVAS_ADMIN_USERNAME（默认 admin），连接使用 DATABASE_URL。
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PrismaClient } = require("@prisma/client");

const password = String(process.argv[2] || "");
if (password.length < 8 || password.length > 128) {
	console.error("用法: node scripts/reset-admin-password.mjs '<新密码，至少 8 位>'");
	process.exit(1);
}
const username = String(process.env.TAPCANVAS_ADMIN_USERNAME || "admin").trim() || "admin";
const salt = crypto.randomUUID();
const hash = crypto.pbkdf2Sync(password, salt, 210_000, 32, "sha256").toString("hex");
const nowIso = new Date().toISOString();
const prisma = new PrismaClient();
try {
	const user = await prisma.users.findFirst({ where: { login: username }, select: { id: true } });
	if (!user) {
		console.error(`未找到管理员账号: ${username}`);
		process.exitCode = 1;
	} else {
		await prisma.$transaction(async (tx) => {
			await tx.users.update({
				where: { id: user.id },
				data: { password_hash: hash, password_salt: salt, password_updated_at: nowIso, updated_at: nowIso },
			});
			await tx.auth_sessions.updateMany({
				where: { user_id: user.id, revoked_at: null },
				data: { revoked_at: nowIso, revoked_reason: "admin_password_reset" },
			});
		});
		console.log(`已更新管理员 ${username} 的密码并撤销其现有会话`);
	}
} finally {
	await prisma.$disconnect();
}

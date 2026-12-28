import type { WorkerEnv } from "../../types";
import { AppError } from "../../middleware/error";

export type Capability = "chat" | "image" | "video" | "vision" | "workflow";

const CAPABILITY_LABELS: Record<Capability, string> = {
	chat: "对话",
	image: "生图",
	video: "生视频",
	vision: "图像理解",
	workflow: "工作流",
};

function readFlag(env: WorkerEnv, key: string, fallback: boolean): boolean {
	const raw = (env as Record<string, unknown>)[key] ?? globalThis.process?.env?.[key];
	if (typeof raw !== "string" || !raw.trim()) return fallback;
	return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

export function isCapabilityEnabled(env: WorkerEnv, capability: Capability): boolean {
	return readFlag(env, `TAP_${capability.toUpperCase()}_ENABLED`, true);
}

export function isCapabilityBillingEnabled(env: WorkerEnv, capability: Capability): boolean {
	return readFlag(env, `TAP_${capability.toUpperCase()}_BILLING_ENABLED`, true);
}

export function assertCapabilityEnabled(env: WorkerEnv, capability: Capability): void {
	if (isCapabilityEnabled(env, capability)) return;
	throw new AppError(`当前未开放${CAPABILITY_LABELS[capability]}能力`, {
		status: 503,
		code: `${capability}_disabled`,
	});
}

export function capabilityForTaskKind(kind: string): Capability | null {
	switch (kind) {
		case "chat":
		case "prompt_refine":
			return "chat";
		case "image_to_prompt":
			return "vision";
		case "text_to_image":
		case "image_edit":
		case "image_remove_bg":
			return "image";
		case "text_to_video":
		case "image_to_video":
		case "video_edit":
		case "image_to_3d":
		case "video_enhance":
			return "video";
		default:
			return null;
	}
}

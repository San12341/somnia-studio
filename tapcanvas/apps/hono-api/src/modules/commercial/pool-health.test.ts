import { describe, expect, it } from "vitest";
import {
	classifyObservation, evaluateProbeWindow, incidentFingerprint, recoveryAfterSuccesses, shouldIsolate,
} from "./pool-health.service";

describe("号池真实探活判定", () => {
	it("HTTP 200 但未分配工作区、空流、坏视频均不健康且可隔离账号层", () => {
		const unassigned = classifyObservation({ httpStatus: 200, assignedWorkspace: false, streamText: "ok" });
		expect(unassigned).toMatchObject({ layer: "account", status: "WORKSPACE_UNASSIGNED", healthy: false, isolatable: true });
		const empty = classifyObservation({ httpStatus: 200, assignedWorkspace: true, streamText: "   " });
		expect(empty).toMatchObject({ layer: "output", status: "EMPTY_OUTPUT", healthy: false });
		const badVideo = classifyObservation({ httpStatus: 200, artifactReadable: false });
		expect(badVideo).toMatchObject({ status: "BAD_MEDIA", healthy: false });
		const ok = classifyObservation({ httpStatus: 200, assignedWorkspace: true, streamText: "OK", artifactReadable: true, decodeOk: true });
		expect(ok).toMatchObject({ layer: "output", status: "SUCCESS", healthy: true, errorCode: null });
		expect(shouldIsolate(unassigned)).toBe(true);
		expect(shouldIsolate(empty)).toBe(false);
	});

	it("连接层鉴权失败与超时分别归类", () => {
		expect(classifyObservation({ httpStatus: 401 })).toMatchObject({ layer: "connection", status: "AUTH_REJECTED" });
		expect(classifyObservation({ timedOut: true })).toMatchObject({ layer: "output", status: "TIMEOUT" });
	});

	it("连续 3 次失败或窗口样本达标后失败率超阈值触发告警", () => {
		const now = Date.parse("2026-12-27T01:00:00.000Z");
		const ts = (sec: number) => new Date(now - sec * 1000).toISOString();
		const thresholds = { failureThreshold: 3, minSamples: 20, failureRateWindowSeconds: 600, failureRateThresholdPercent: 20 };
		const threeFails = evaluateProbeWindow([{ status: "SUCCESS", checked_at: ts(60) }, { status: "FAILED", checked_at: ts(50) }, { status: "FAILED", checked_at: ts(40) }, { status: "FAILED", checked_at: ts(30) }], thresholds, now);
		expect(threeFails.alert).toBe(true);
		expect(threeFails.reasons).toContain("CONSECUTIVE_FAILURES");
		const samples = Array.from({ length: 20 }, (_, i) => ({ status: i < 4 ? "FAILED" : "SUCCESS", checked_at: ts(100 + i) }));
		const rate = evaluateProbeWindow(samples, thresholds, now);
		expect(rate.reasons).toContain("FAILURE_RATE_EXCEEDED");
		expect(rate.windowSampleCount).toBe(20);
		const healthy = evaluateProbeWindow(Array.from({ length: 20 }, (_, i) => ({ status: "SUCCESS", checked_at: ts(100 + i) })), thresholds, now);
		expect(healthy.alert).toBe(false);
	});

	it("按节点/能力/模型/错误码合并指纹，连续成功达到恢复阈值", () => {
		expect(incidentFingerprint({ node: "Node", capability: "chat", modelKey: "muse-spark", errorCode: "WORKSPACE_UNASSIGNED" })).toBe("node:chat:muse-spark:workspace_unassigned");
		expect(recoveryAfterSuccesses(1, 2)).toBe(false);
		expect(recoveryAfterSuccesses(2, 2)).toBe(true);
	});
});

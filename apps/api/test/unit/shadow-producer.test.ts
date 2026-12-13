import { describe, expect, it } from "vitest";
import { staticCatalog } from "../../src/catalog/catalog";
import { buildShadowMessage, deriveShadowJobId, deriveShadowSample } from "../../src/shadow/producer";
import {
  parseShadowQueueMessage,
  parseShadowProjectConfig,
  SHADOW_MESSAGE_MAX_BYTES,
  shadowMessageBytes,
} from "../../src/shadow/types";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { extractFeatures } from "../../src/routing/features";
import { planForMode, type EngineInput } from "../../src/routing/engine";
import { makeEnv } from "../helpers";

function input() {
  const h = makeEnv();
  const request = {
    model: "auto:balance",
    temperature: 0.2,
    router: { task: "classification" as const },
    messages: [{ role: "user" as const, content: "hello" }],
  };
  const features = extractFeatures({ request, policy: DEFAULT_POLICY, routerTotalTimeoutMs: 2_000 });
  const engineInput: EngineInput = {
    catalog: staticCatalog,
    policy: DEFAULT_POLICY,
    allowlist: new Set(["glm-5.3", "glm-5.3-flash", "claude-fable-5"]),
    features,
  };
  const primary = planForMode(engineInput, "balance").plan[0];
  if (primary === undefined) throw new Error("test route missing");
  return {
    env: h.env,
    project: {
      id: "project-shadow",
      name: "project-shadow",
      environment: "dev",
      status: "active",
      defaultMode: "static:baseline",
      defaultPool: "all" as const,
      allowedModels: [...engineInput.allowlist],
      dailyRequestLimit: 0,
      pseudonym: "prj_test",
      shadow: {
        enabled: true,
        targetAlias: "glm-5.3",
        sampleBps: 10_000,
        perRequestCapMicrousd: 1_000_000,
        dailyCapMicrousd: 2_000_000,
        captureContent: false,
        retentionDays: 30,
      },
    },
    request,
    requestId: "request-shadow-1",
    policyVersion: DEFAULT_POLICY.version,
    engineInput,
    features,
    primary,
    primaryCacheStatus: "skip" as const,
    killSwitch: false,
    nowMs: 1_700_000_000_000,
  };
}

describe("shadow producer", () => {
  it("fails closed when any persisted numeric config field is null or malformed", () => {
    const valid = {
      shadow_enabled: 1,
      shadow_target_alias: "glm-5.3",
      shadow_sample_bps: 10_000,
      shadow_per_request_cap_microusd: 1_000,
      shadow_daily_cap_microusd: 10_000,
      shadow_capture_content: 0,
      shadow_retention_days: 30,
    };
    expect(parseShadowProjectConfig(valid).enabled).toBe(true);
    expect(parseShadowProjectConfig({ ...valid, shadow_capture_content: null }).enabled).toBe(false);
    expect(parseShadowProjectConfig({ ...valid, shadow_sample_bps: "1.5" }).enabled).toBe(false);
  });

  it("derives deterministic domain-separated sampling and opaque job ids", async () => {
    const parts = ["project", "dev", "request", "v2", "primary", "shadow"];
    const a = await deriveShadowSample("secret-a", parts);
    const b = await deriveShadowSample("secret-a", parts);
    const c = await deriveShadowSample("secret-b", parts);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a.bucket).toBeGreaterThanOrEqual(0);
    expect(a.bucket).toBeLessThan(10_000);
    expect(a.jobId).toMatch(/^[0-9a-f]{48}$/);
    expect(a.jobId).not.toContain("project");
    expect(await deriveShadowJobId("secret-a", parts, 100)).not.toBe(
      await deriveShadowJobId("secret-a", parts, 101),
    );
  });

  it("builds a strict bounded message for an eligible sampled request", async () => {
    const built = await buildShadowMessage(input());
    expect(built.status).toBe("enqueued");
    expect(built.message?.shadow_alias).toBe("glm-5.3");
    expect(built.message?.primary_alias).toBe("glm-5.3-flash");
    expect(built.message?.job_id).toMatch(/^[0-9a-f]{48}$/);
  });

  it("accepts the exact conservative Queue boundary and identifies one byte over", async () => {
    const built = await buildShadowMessage(input());
    if (built.message === undefined) throw new Error("message missing");
    const message = { ...built.message, primary_completion: "" };
    const remaining = SHADOW_MESSAGE_MAX_BYTES - shadowMessageBytes(message);
    expect(remaining).toBeGreaterThan(0);
    message.primary_completion = "x".repeat(remaining);
    expect(shadowMessageBytes(message)).toBe(SHADOW_MESSAGE_MAX_BYTES);
    expect(parseShadowQueueMessage(message)).not.toBeNull();
    message.primary_completion += "x";
    expect(shadowMessageBytes(message)).toBe(SHADOW_MESSAGE_MAX_BYTES + 1);
  });

  it("fails closed for kill switch, high risk, and per-request spend cap", async () => {
    expect((await buildShadowMessage({ ...input(), killSwitch: true })).status).toBe("ineligible");
    expect((await buildShadowMessage({
      ...input(),
      features: { ...input().features, riskClass: "high" },
    })).status).toBe("ineligible");
    const capped = input();
    capped.project.shadow = { ...capped.project.shadow, perRequestCapMicrousd: 0 };
    expect((await buildShadowMessage(capped)).status).toBe("over_cap");
  });

  it("excludes streaming, tool surfaces, and a target equal to primary", async () => {
    const streaming = input();
    streaming.features = { ...streaming.features, streaming: true };
    expect((await buildShadowMessage(streaming)).status).toBe("ineligible");

    const tools = input();
    tools.features = { ...tools.features, tools: true };
    expect((await buildShadowMessage(tools)).status).toBe("ineligible");

    const same = input();
    same.project.shadow = { ...same.project.shadow, targetAlias: same.primary.alias };
    expect((await buildShadowMessage(same)).status).toBe("ineligible");
  });
});

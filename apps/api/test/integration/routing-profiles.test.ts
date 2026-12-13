import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_MODELS } from "../legacy-models";
import { adminRequest, chatRequest, makeEnv, readJson, seedKey, seedProject, type TestHarness } from "../helpers";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ALL_ALIASES = [...LEGACY_MODELS, "claude-sonnet-5", "claude-opus-5.5", "claude-fable-5.1", "gpt-6-luna", "gpt-6.2-astra", "gpt-6.1-terra", "claude-haiku-4.5"];

async function seedProfileViaApi(projectId: string, adminKey: string, body: Record<string, unknown>): Promise<Response> {
  return adminRequest(h.env, adminKey, "/routing-profiles", { method: "POST", body: JSON.stringify(body) });
}

describe("routing profiles in the pipeline (ADR-0031)", () => {
  beforeEach(() => {
    // The direct lanes require their secrets; give the harness all three
    // so lane selection can actually match profile preferences.
    const tunable = h.env as unknown as Record<string, string>;
    tunable.OPENAI_API_KEY = "test-only-openai-key";
    tunable.ANTHROPIC_API_KEY = "test-only-anthropic-key";
    tunable.ZAI_CODING_PLAN_API_KEY = "test-only-zai-key";
  });

  it("the project default profile drives pool and lane order for un-annotated traffic", async () => {
    const projectId = await seedProject(h.d1, { id: "p-prof-default", allowlist: ALL_ALIASES });
    const inferenceKey = await seedKey(h.d1, projectId);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });

    const created = await seedProfileViaApi(projectId, adminKey, {
      profileId: "plan-first",
      modelPool: "glm",
      providerPool: ["zai"],
      isDefault: true,
      reason: "ride the plan",
    });
    expect(created.status).toBe(200);

    const response = await chatRequest(h.env, inferenceKey, {
      model: "auto",
      messages: [{ role: "user", content: "Reply with exactly: PROFILE_OK" }],
      max_tokens: 400,
    });
    expect(response.status).toBe(200);
    // Profile pool glm narrows to GLM; zai lane serves it (key present).
    expect(response.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(response.headers.get("x-router-lane")).toBe("zai");
    expect(response.headers.get("x-router-profile")).toBe("plan-first");
  });

  it("caller-selected profile wins over the project default", async () => {
    const projectId = await seedProject(h.d1, { id: "p-prof-caller", allowlist: ALL_ALIASES });
    const inferenceKey = await seedKey(h.d1, projectId);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    await seedProfileViaApi(projectId, adminKey, {
      profileId: "plan-first", modelPool: "glm", providerPool: ["zai"], isDefault: true, reason: "default",
    });
    await seedProfileViaApi(projectId, adminKey, {
      profileId: "frontier", modelPool: "anthropic", providerPool: ["anthropic"], reason: "hard tasks",
    });

    const response = await chatRequest(h.env, inferenceKey, {
      model: "auto",
      router: { profile: "frontier", complexity: "complex" },
      messages: [{ role: "user", content: "Design a migration plan with trade-offs" }],
      max_tokens: 400,
    });
    expect(response.status).toBe(200);
    // Balance + complex on the anthropic pool: the policy priors put
    // Fable 5.1 (0.995) ahead of Opus 5.5 (0.985).
    expect(response.headers.get("x-router-model")).toBe("claude-fable-5.1");
    expect(response.headers.get("x-router-lane")).toBe("anthropic");
    expect(response.headers.get("x-router-profile")).toBe("frontier");
  });

  it("an unknown caller profile fails validation with a clear error", async () => {
    const projectId = await seedProject(h.d1, { id: "p-prof-unknown" });
    const key = await seedKey(h.d1, projectId);
    const response = await chatRequest(h.env, key, {
      model: "auto",
      router: { profile: "no-such-scenario" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(400);
    const body = await readJson<{ error?: { message?: string } }>(response);
    expect(body.error?.message).toContain("unknown routing profile");
  });

  it("an explicit caller pool overrides the profile's model pool", async () => {
    const projectId = await seedProject(h.d1, { id: "p-prof-override", allowlist: ALL_ALIASES });
    const inferenceKey = await seedKey(h.d1, projectId);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    await seedProfileViaApi(projectId, adminKey, {
      profileId: "frontier", modelPool: "anthropic", providerPool: ["anthropic"], isDefault: true, reason: "frontier default",
    });

    // Caller pins the glm pool but keeps the profile's provider pool:
    // glm aliases have no anthropic lane, and the scenario is bounded —
    // the provider pool is authoritative, so the OpenRouter tail serves it.
    const response = await chatRequest(h.env, inferenceKey, {
      model: "auto",
      router: { profile: "frontier", pool: "glm" },
      messages: [{ role: "user", content: "Reply with exactly: POOL_OK" }],
      max_tokens: 400,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(response.headers.get("x-router-lane")).toBe("openrouter");
  });

  it("CRUD: upsert, duplicate-default rule, delete, and audit are visible", async () => {
    const projectId = await seedProject(h.d1, { id: "p-prof-crud", allowlist: ALL_ALIASES });
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });

    const first = await seedProfileViaApi(projectId, adminKey, {
      profileId: "plan-first", modelPool: "glm", providerPool: ["zai", "openrouter"], isDefault: true, reason: "create",
    });
    expect(first.status).toBe(200);
    const second = await seedProfileViaApi(projectId, adminKey, {
      profileId: "frontier", modelPool: "anthropic", providerPool: ["anthropic"], isDefault: true, reason: "switch default",
    });
    expect(second.status).toBe(200);

    const list = await adminRequest(h.env, adminKey, "/routing-profiles");
    const body = await readJson<{ profiles: Array<{ profileId: string; isDefault: boolean }>; defaultProfileId: string | null; audit: unknown[] }>(list);
    // Only one default survives a default switch.
    expect(body.defaultProfileId).toBe("frontier");
    expect(body.profiles.find((p) => p.profileId === "plan-first")?.isDefault).toBe(false);
    expect(body.audit.length).toBe(2);

    const del = await adminRequest(h.env, adminKey, "/routing-profiles/delete", {
      method: "POST",
      body: JSON.stringify({ profileId: "frontier", reason: "cleanup" }),
    });
    expect(del.status).toBe(200);
    const after = await adminRequest(h.env, adminKey, "/routing-profiles");
    const afterBody = await readJson<{ defaultProfileId: string | null }>(after);
    expect(afterBody.defaultProfileId).toBeNull();

    const rejected = await seedProfileViaApi(projectId, adminKey, {
      profileId: "bad-lanes", modelPool: "glm", providerPool: ["zai", "zai"], reason: "dupes",
    });
    expect(rejected.status).toBe(400);
  });

  it("built-in scenarios work with zero configuration", async () => {
    const projectId = await seedProject(h.d1, { id: "p-prof-builtin", allowlist: ALL_ALIASES });
    const inferenceKey = await seedKey(h.d1, projectId);
    const response = await chatRequest(h.env, inferenceKey, {
      model: "auto",
      router: { profile: "frontier", complexity: "complex" },
      messages: [{ role: "user", content: "Design a migration plan with trade-offs" }],
      max_tokens: 400,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-profile")).toBe("frontier");
    expect(response.headers.get("x-router-lane")).toBe("anthropic");
  });

  it("without any profile, behavior is unchanged (pool fallback + openrouter lanes)", async () => {
    const projectId = await seedProject(h.d1, { id: "p-prof-legacy" });
    const key = await seedKey(h.d1, projectId);
    const response = await chatRequest(h.env, key, {
      model: "auto",
      router: { pool: "openai", mode: "balance", complexity: "simple" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    // Legacy precedence with all lane keys configured: the openai pool
    // serves on the direct openai lane.
    expect(response.headers.get("x-router-lane")).toBe("openai");
    expect(response.headers.get("x-router-profile")).toBe("none");
  });
});

/** Metadata-only request activity persistence and project-scoped admin reads. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adminRequest,
  chatRequest,
  makeEnv,
  readJson,
  seedKey,
  seedProject,
  type TestHarness,
} from "../helpers";
import { ACTIVITY_RETENTION_DAYS, runActivityRetention } from "../../src/activity/store";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => vi.restoreAllMocks());

describe("request activity", () => {
  it("stores provider-reported usage and safe gateway identifiers", async () => {
    const projectId = await seedProject(h.d1);
    const inferenceKey = await seedKey(h.d1, projectId);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    h.upstream.behavior = () => new Response(JSON.stringify({
      id: "gen-provider-1",
      model: "z-ai/glm-5.3",
      provider_name: "Parasail",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.000025 },
    }), { headers: {
      "content-type": "application/json",
      "cf-aig-log-id": "aig-log-1",
      "x-generation-id": "gen-header-1",
    } });

    const chat = await chatRequest(h.env, inferenceKey, {
      model: "glm-5.3",
      messages: [{ role: "user", content: "usage truth" }],
    });
    expect(chat.status).toBe(200);
    await chat.text();
    await vi.waitFor(() => expect(h.d1.requestActivity.size).toBe(1));

    const body = await readJson<{ items: Array<Record<string, unknown>> }>(
      await adminRequest(h.env, adminKey, "/activity"),
    );
    expect(body.items[0]).toMatchObject({
      providerName: "Parasail",
      upstreamModel: "z-ai/glm-5.3",
      gatewayLogId: "aig-log-1",
      generationId: "gen-provider-1",
      finishReason: "stop",
      inputTokens: 10,
      outputTokens: 5,
      actualMicrousd: 25,
      costKind: "provider_reported",
    });
  });

  it("persists terminal routing metadata and exposes it to the project admin", async () => {
    const projectId = await seedProject(h.d1);
    const inferenceKey = await seedKey(h.d1, projectId);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });

    const chat = await chatRequest(
      h.env,
      inferenceKey,
      {
        model: "auto:balance",
        messages: [{ role: "user", content: "activity metadata test" }],
      },
      { headers: { "x-request-id": "req-activity-1" } },
    );
    expect(chat.status).toBe(200);
    await chat.text();
    await vi.waitFor(() => expect(h.d1.requestActivity.size).toBe(1));

    const response = await adminRequest(h.env, adminKey, "/activity?limit=25");
    expect(response.status).toBe(200);
    const body = await readJson<{
      items: Array<Record<string, unknown>>;
      privacy: { contentCaptured: boolean; costKind: string };
    }>(response);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      requestId: "req-activity-1",
      status: 200,
      taskClass: "general-generation",
      taskSubtype: "general-generation",
      classifierSource: "local",
      classifierConfidence: 0.55,
      contentCaptured: false,
    });
    expect(body.items[0]).not.toHaveProperty("projectId");
    expect(body.items[0]).not.toHaveProperty("keyId");
    expect(body.items[0]).not.toHaveProperty("prompt");
    expect(body.items[0]).not.toHaveProperty("completion");
    expect(JSON.stringify(body.items[0])).not.toContain("activity metadata test");
    expect(body.privacy).toEqual({ contentCaptured: false, costKind: "per_request_provenance" });
  });

  it("records the effective named pool without capturing request content", async () => {
    const projectId = await seedProject(h.d1);
    const inferenceKey = await seedKey(h.d1, projectId);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    const chat = await chatRequest(h.env, inferenceKey, {
      model: "auto:balance",
      messages: [{ role: "user", content: "private-pool-content" }],
      router: { pool: "glm" },
    });
    expect(chat.status).toBe(200);
    await chat.text();
    await vi.waitFor(() => expect(h.d1.requestActivity.size).toBe(1));
    const body = await readJson<{ items: Array<Record<string, unknown>> }>(
      await adminRequest(h.env, adminKey, "/activity"),
    );
    expect(body.items[0]?.pool).toBe("glm");
    expect(JSON.stringify(body.items)).not.toContain("private-pool-content");
  });

  it("returns 404 when another project requests an activity id", async () => {
    const firstProject = await seedProject(h.d1);
    const firstAdmin = await seedKey(h.d1, firstProject, { role: "admin" });
    const secondProject = await seedProject(h.d1);
    const secondAdmin = await seedKey(h.d1, secondProject, { role: "admin" });
    const id = "123e4567-e89b-42d3-a456-426614174000";
    h.d1.requestActivity.set(id, {
      id,
      project_id: firstProject,
      request_id: "req-private",
      key_id: "key-private",
      model_alias: "glm-5.3-flash",
      reason: "mode_scored",
      policy_version: "v2",
      stream: 0,
      status: 200,
      upstream_status: 200,
      duration_ms: 10,
      estimated_microusd: 4,
      fallback_count: 0,
      cache_status: "skip",
      error_code: null,
      stream_outcome: "completed",
      mode: "balance",
      task_class: "general-generation",
      risk_class: "low",
      policy_source: "compiled",
      affinity: "none",
      attempts: 1,
      escalations: 0,
      experiment_id: null,
      cohort: null,
      adaptive_run_id: null,
      adaptive_cohort: null,
      provider_name: null,
      upstream_model: "z-ai/glm-5.3-flash",
      gateway_log_id: null,
      generation_id: null,
      finish_reason: null,
      input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      cache_read_tokens: null,
      time_to_first_token_ms: null,
      actual_microusd: null,
      cost_kind: "catalog_estimate",
      attempt_timeline: null,
      created_at: Date.now(),
    });

    expect((await adminRequest(h.env, firstAdmin, `/activity/${id}`)).status).toBe(200);
    expect((await adminRequest(h.env, secondAdmin, `/activity/${id}`)).status).toBe(404);
  });

  it("rejects invalid activity filters", async () => {
    const projectId = await seedProject(h.d1);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    expect((await adminRequest(h.env, adminKey, "/activity?outcome=maybe")).status).toBe(400);
    expect((await adminRequest(h.env, adminKey, "/activity?from=20&to=10")).status).toBe(400);
  });

  it("returns project-scoped shadow evidence and an explicit promotion decision", async () => {
    const projectId = await seedProject(h.d1);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    h.d1.evaluations.set("shadow-1", {
      project_id: projectId,
      shadow_alias: "glm-5.3-flash",
      shadow_valid: 1,
      shadow_latency_ms: 42,
      estimated_microusd: 5,
      created_at: Date.now(),
    });
    const response = await adminRequest(h.env, adminKey, "/shadow/report?alias=glm-5.3-flash&days=30");
    expect(response.status).toBe(200);
    const body = await readJson<{ report: { decision: string; sampleSize: number }; evaluations: unknown[] }>(response);
    expect(body.report).toMatchObject({ decision: "insufficient_evidence", sampleSize: 1 });
    expect(body.evaluations).toHaveLength(1);
  });

  it("creates a key once, lists metadata only, and revokes it", async () => {
    const projectId = await seedProject(h.d1);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    const createdResponse = await adminRequest(h.env, adminKey, "/keys", {
      method: "POST",
      body: JSON.stringify({ role: "inference", reason: "integration rotation" }),
    });
    expect(createdResponse.status).toBe(201);
    const created = await readJson<{ key: string; meta: { id: string; prefix: string }; secretReturnedOnce: boolean }>(createdResponse);
    expect(created.key).toMatch(/^asr_/);
    expect(created.secretReturnedOnce).toBe(true);

    const listed = await readJson<{ keys: Array<Record<string, unknown>>; secretValuesReturned: boolean }>(
      await adminRequest(h.env, adminKey, "/keys"),
    );
    expect(listed.secretValuesReturned).toBe(false);
    expect(listed.keys.some((key) => key.id === created.meta.id)).toBe(true);
    expect(listed.keys[0]).not.toHaveProperty("key_hash");
    expect(listed.keys[0]).not.toHaveProperty("secret");

    expect((await chatRequest(h.env, created.key, { model: "glm-5.3", messages: [{ role: "user", content: "before revoke" }] })).status).toBe(200);
    const revoked = await adminRequest(h.env, adminKey, `/keys/${created.meta.id}/revoke`, {
      method: "POST",
      body: JSON.stringify({ reason: "rotation complete" }),
    });
    expect(revoked.status).toBe(200);
    expect((await chatRequest(h.env, created.key, { model: "glm-5.3", messages: [{ role: "user", content: "after revoke" }] })).status).toBe(401);
  });

  it("forbids self-revocation of the current admin key", async () => {
    const projectId = await seedProject(h.d1);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    const currentId = [...h.d1.keys.values()].find((row) => row.project_id === projectId)?.id;
    const response = await adminRequest(h.env, adminKey, `/keys/${currentId}/revoke`, {
      method: "POST",
      body: JSON.stringify({ reason: "unsafe" }),
    });
    expect(response.status).toBe(403);
  });

  it("deletes activity older than the fixed metadata retention window", async () => {
    const now = 2_000_000_000_000;
    const cutoff = now - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const base = {
      project_id: "project-retention",
      request_id: "request",
      key_id: "key",
      model_alias: "glm-5.3-flash",
      reason: "mode_scored",
      policy_version: "v2",
      stream: 0,
      status: 200,
      upstream_status: 200,
      duration_ms: 1,
      estimated_microusd: 1,
      fallback_count: 0,
      cache_status: "skip",
      error_code: null,
      stream_outcome: "completed",
      mode: "balance",
      task_class: "general-generation",
      risk_class: "low",
      policy_source: "compiled",
      affinity: "none",
      attempts: 1,
      escalations: 0,
      experiment_id: null,
      cohort: null,
      adaptive_run_id: null,
      adaptive_cohort: null,
      provider_name: null,
      upstream_model: null,
      gateway_log_id: null,
      generation_id: null,
      finish_reason: null,
      input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      cache_read_tokens: null,
      time_to_first_token_ms: null,
      actual_microusd: null,
      cost_kind: "catalog_estimate" as const,
      attempt_timeline: null,
    };
    h.d1.requestActivity.set("old", { id: "old", ...base, created_at: cutoff - 1 });
    h.d1.requestActivity.set("fresh", { id: "fresh", ...base, created_at: cutoff });

    expect(await runActivityRetention(h.env.DB, now)).toBe(1);
    expect([...h.d1.requestActivity.keys()]).toEqual(["fresh"]);
  });
});

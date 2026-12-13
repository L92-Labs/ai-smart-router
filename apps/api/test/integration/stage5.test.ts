import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { segmentComponents, segmentKey } from "../../src/adaptive/segments";
import { exploreBucket, holdoutBucket } from "../../src/adaptive/explore";
import { extractFeatures } from "../../src/routing/features";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import {
  adaptiveAdminRequest,
  chatRequest,
  feedbackRequest,
  makeEnv,
  readJson,
  seedAdaptiveConfig,
  seedAdaptiveDeployment,
  seedAdaptiveObservation,
  seedAdaptiveRun,
  seedKey,
  seedPolicyDocument,
  seedProject,
  seedPromotion,
  seedSegmentRoute,
  type TestHarness,
} from "../helpers";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => vi.restoreAllMocks());

async function seedAdaptiveProject(id: string) {
  const projectId = await seedProject(h.d1, { id });
  const policy = await seedPolicyDocument(h.d1, projectId, { document: DEFAULT_POLICY });
  const inferenceKey = await seedKey(h.d1, projectId);
  const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
  const feedbackKey = await seedKey(h.d1, projectId, { role: "feedback" });
  seedAdaptiveConfig(h.d1, projectId, {
    enabled: true,
    holdoutBps: 0,
    explorationBps: 0,
    minHoldoutSamples: 20,
  });
  return { projectId, policy, inferenceKey, adminKey, feedbackKey };
}

function keyFor(
  task: "classification" | "unknown",
  tools = false,
  structuredStream = false,
): string {
  const request = {
    model: "auto:balance",
    messages: [{ role: "user" as const, content: "hello" }],
    router: task === "unknown" ? { task: "not-a-task" } : { task },
    ...(structuredStream
      ? { stream: true as const, response_format: { type: "json_object" as const } }
      : {}),
    ...(tools
      ? { tools: [{ type: "function" as const, function: { name: "do_work", parameters: {} } }] }
      : {}),
  };
  return segmentKey(
    segmentComponents(
      extractFeatures({ request, policy: DEFAULT_POLICY, routerTotalTimeoutMs: 2_000 }),
      "balance",
    ),
  );
}

describe("stage 5 adaptive chat", () => {
  it("serves a promoted learned route and emits bounded metadata", async () => {
    const seeded = await seedAdaptiveProject("p-s5-chat");
    const runId = "arun-s5-chat";
    seedAdaptiveRun(h.d1, seeded.projectId, runId, {
      policyVersion: seeded.policy.version,
      policyHash: seeded.policy.docHash,
    });
    seedAdaptiveDeployment(h.d1, seeded.projectId, runId, {
      policyVersion: seeded.policy.version,
      policyHash: seeded.policy.docHash,
    });
    seedPromotion(h.d1, seeded.projectId, "glm-5.3-flash");
    seedSegmentRoute(h.d1, runId, keyFor("classification"), { explorationAlias: null });

    const response = await chatRequest(h.env, seeded.inferenceKey, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hello" }],
      router: { task: "classification" },
    }, { headers: { "x-request-id": "adaptive-chat-1" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(response.headers.get("x-router-adaptive")).toMatch(
      /^arun-s5-chat:[a-f0-9]{16}:learned:learned_hit$/,
    );
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.d1.adaptiveObservations.get(`${seeded.projectId}:adaptive-chat-1`)).toMatchObject({
      cohort: "learned",
      model_alias: "glm-5.3-flash",
    });
  });

  it("keeps the promoted learned model first for structured streaming", async () => {
    const seeded = await seedAdaptiveProject("p-s5-structured-stream");
    const runId = "arun-s5-structured-stream";
    seedAdaptiveRun(h.d1, seeded.projectId, runId);
    seedAdaptiveDeployment(h.d1, seeded.projectId, runId, { policyVersion: seeded.policy.version, policyHash: seeded.policy.docHash });
    seedPromotion(h.d1, seeded.projectId, "glm-5.3-flash");
    seedSegmentRoute(h.d1, runId, keyFor("classification", false, true), {
      explorationAlias: null,
    });
    h.upstream.behavior = () =>
      new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });

    const response = await chatRequest(
      h.env,
      seeded.inferenceKey,
      {
        model: "auto:balance",
        stream: true,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: "hello" }],
        router: { task: "classification" },
      },
      { headers: { "x-request-id": "adaptive-structured-stream" } },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(response.headers.get("x-router-adaptive")).toMatch(/:learned:learned_hit$/);
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      h.d1.adaptiveObservations.get(
        `${seeded.projectId}:adaptive-structured-stream`,
      ),
    ).toMatchObject({ cohort: "learned", model_alias: "glm-5.3-flash" });
  });

  it.each([
    ["unknown", false],
    ["classification", true],
  ] as const)("keeps %s/tools=%s traffic static and never explores", async (task, tools) => {
    const seeded = await seedAdaptiveProject(`p-s5-safe-${task}-${tools}`);
    seedAdaptiveConfig(h.d1, seeded.projectId, {
      enabled: true,
      holdoutBps: 0,
      explorationBps: 9_999,
      minHoldoutSamples: 20,
    });
    const runId = `arun-safe-${task}-${tools}`;
    seedAdaptiveRun(h.d1, seeded.projectId, runId);
    seedAdaptiveDeployment(h.d1, seeded.projectId, runId, { policyVersion: seeded.policy.version, policyHash: seeded.policy.docHash });
    seedPromotion(h.d1, seeded.projectId, "glm-5.3-flash");
    seedPromotion(h.d1, seeded.projectId, "glm-5.3");
    seedSegmentRoute(h.d1, runId, keyFor(task, tools), {
      selectedAlias: "glm-5.3-flash",
      explorationAlias: "glm-5.3",
    });
    const response = await chatRequest(h.env, seeded.inferenceKey, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hello" }],
      ...(task === "unknown" ? { router: { task: "not-a-task" } } : { router: { task } }),
      ...(tools
        ? { tools: [{ type: "function", function: { name: "do_work", parameters: {} } }] }
        : {}),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3");
    expect(response.headers.get("x-router-adaptive")).toMatch(/:safe:safe_static$/);
  });

  it("serves and records the immutable static holdout cohort", async () => {
    const seeded = await seedAdaptiveProject("p-s5-holdout");
    const runId = "arun-s5-holdout";
    seedAdaptiveConfig(h.d1, seeded.projectId, {
      enabled: true,
      holdoutBps: 9_999,
      explorationBps: 0,
      minHoldoutSamples: 20,
    });
    seedAdaptiveRun(h.d1, seeded.projectId, runId);
    seedAdaptiveDeployment(h.d1, seeded.projectId, runId, { policyVersion: seeded.policy.version, policyHash: seeded.policy.docHash });
    seedPromotion(h.d1, seeded.projectId, "glm-5.3-flash");
    seedSegmentRoute(h.d1, runId, keyFor("classification", false, true), {
      explorationAlias: null,
    });
    let nonce = "";
    for (let index = 0; index < 20_000; index += 1) {
      const candidate = `holdout-${index}`;
      if (
        await holdoutBucket({
          derivationKey: "test-only-derivation-key",
          projectId: seeded.projectId,
          runId,
          nonce: candidate,
        }) < 9_999
      ) {
        nonce = candidate;
        break;
      }
    }
    expect(nonce).not.toBe("");
    vi.spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("experiment-nonce")
      .mockReturnValueOnce(nonce)
      .mockReturnValue("observation-split");
    h.upstream.behavior = () =>
      new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    const response = await chatRequest(h.env, seeded.inferenceKey, {
      model: "auto:balance",
      stream: true,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hello" }],
      router: { task: "classification" },
    }, { headers: { "x-request-id": "holdout-request" } });
    expect(response.headers.get("x-router-model")).toBe("glm-5.3");
    expect(response.headers.get("x-router-adaptive")).toMatch(/:holdout:holdout$/);
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.d1.adaptiveObservations.get(`${seeded.projectId}:holdout-request`)?.cohort).toBe(
      "holdout",
    );
  });

  it("serves only a promoted exploration alias and records explore", async () => {
    const seeded = await seedAdaptiveProject("p-s5-explore");
    const runId = "arun-s5-explore";
    seedAdaptiveConfig(h.d1, seeded.projectId, {
      enabled: true,
      holdoutBps: 0,
      explorationBps: 9_999,
      minHoldoutSamples: 20,
    });
    seedAdaptiveRun(h.d1, seeded.projectId, runId);
    seedAdaptiveDeployment(h.d1, seeded.projectId, runId, { policyVersion: seeded.policy.version, policyHash: seeded.policy.docHash });
    seedPromotion(h.d1, seeded.projectId, "glm-5.3-flash");
    seedPromotion(h.d1, seeded.projectId, "claude-fable-5");
    const segment = keyFor("classification");
    seedSegmentRoute(h.d1, runId, segment, {
      selectedAlias: "glm-5.3-flash",
      explorationAlias: "claude-fable-5",
    });
    let nonce = "";
    for (let index = 0; index < 20_000; index += 1) {
      const candidate = `explore-${index}`;
      if (
        await exploreBucket({
          derivationKey: "test-only-derivation-key",
          projectId: seeded.projectId,
          runId,
          segmentKey: segment,
          nonce: candidate,
        }) < 9_999
      ) {
        nonce = candidate;
        break;
      }
    }
    expect(nonce).not.toBe("");
    vi.spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("experiment-nonce")
      .mockReturnValueOnce(nonce)
      .mockReturnValue("observation-split");
    const response = await chatRequest(h.env, seeded.inferenceKey, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hello" }],
      router: { task: "classification" },
    }, { headers: { "x-request-id": "explore-request" } });
    expect(response.headers.get("x-router-model")).toBe("claude-fable-5");
    expect(response.headers.get("x-router-adaptive")).toMatch(/:explore:explore$/);
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.d1.adaptiveObservations.get(`${seeded.projectId}:explore-request`)?.cohort).toBe(
      "explore",
    );
  });

  it("contains adaptive observation write failures without changing the response", async () => {
    const seeded = await seedAdaptiveProject("p-s5-observe-fail");
    const runId = "arun-observe-fail";
    seedAdaptiveRun(h.d1, seeded.projectId, runId);
    seedAdaptiveDeployment(h.d1, seeded.projectId, runId, { policyVersion: seeded.policy.version, policyHash: seeded.policy.docHash });
    seedPromotion(h.d1, seeded.projectId, "glm-5.3-flash");
    seedSegmentRoute(h.d1, runId, keyFor("classification"), { explorationAlias: null });
    h.d1.failAdaptiveObservations = true;
    const response = await chatRequest(h.env, seeded.inferenceKey, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hello" }],
      router: { task: "classification" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, fake: "completion" });
  });
});

describe("stage 5 admin and feedback", () => {
  it("activates only a current, promoted, quality-safe eligible run and audits it", async () => {
    const seeded = await seedAdaptiveProject("p-s5-admin");
    const runId = "arun-s5-admin";
    seedAdaptiveRun(h.d1, seeded.projectId, runId, {
      policyVersion: seeded.policy.version,
      policyHash: seeded.policy.docHash,
      costReductionBps: 3_000,
      staticQualityLcb: 0.9,
      learnedQualityLcb: 0.88,
    });
    seedPromotion(h.d1, seeded.projectId, "glm-5.3-flash");
    seedSegmentRoute(h.d1, runId, keyFor("classification"), { explorationAlias: null });
    const response = await adaptiveAdminRequest(h.env, seeded.adminKey, "/activate", {
      method: "POST",
      body: JSON.stringify({ run_id: runId, reason: "activate measured candidate" }),
    });
    const payload = await readJson<{ error?: { message?: string } }>(response);
    expect(response.status, payload.error?.message).toBe(200);
    expect(h.d1.adaptiveDeployments.get(seeded.projectId)?.state).toBe("active");
    expect(h.d1.adaptiveAudit.some((row) => row.action === "adaptive_activated")).toBe(true);
    const summary = await adaptiveAdminRequest(h.env, seeded.adminKey, "");
    expect(summary.status).toBe(200);
    const serialized = JSON.stringify(await summary.json());
    expect(serialized).not.toMatch(/acceptedByKeyId|retiredByKeyId|activatedByKeyId|actorKeyId/);
  });

  it("rejects stale activation and does not write an activation audit", async () => {
    const seeded = await seedAdaptiveProject("p-s5-stale");
    const runId = "arun-s5-stale";
    seedAdaptiveRun(h.d1, seeded.projectId, runId, { policyHash: "0".repeat(64) });
    const response = await adaptiveAdminRequest(h.env, seeded.adminKey, "/activate", {
      method: "POST",
      body: JSON.stringify({ run_id: runId, reason: "must reject stale evidence" }),
    });
    expect(response.status).toBe(403);
    expect(h.d1.adaptiveDeployments.has(seeded.projectId)).toBe(false);
    expect(h.d1.adaptiveAudit.some((row) => row.action === "adaptive_activated")).toBe(false);
  });

  it("rejects shadow promotion evidence below the validator threshold", async () => {
    const seeded = await seedAdaptiveProject("p-s5-shadow-promotion");
    for (let index = 0; index < 20; index += 1) {
      h.d1.evaluations.set(`eval-${index}`, {
        project_id: seeded.projectId,
        shadow_alias: "glm-5.3-flash",
        shadow_valid: index < 18 ? 1 : 0,
        shadow_latency_ms: 100,
        estimated_microusd: 10,
        created_at: 1_700_000_000_000 + index,
      });
    }
    const rejected = await adaptiveAdminRequest(h.env, seeded.adminKey, "/promotions/accept", {
      method: "POST",
      body: JSON.stringify({
        alias: "glm-5.3-flash",
        evidence_source: "shadow_report",
        reason: "validate shadow evidence",
      }),
    });
    expect(rejected.status).toBe(403);
    expect(h.d1.promotions.has(`${seeded.projectId}:glm-5.3-flash`)).toBe(false);
  });

  it("rejects named-pool promotion backed by all-pool evidence", async () => {
    const seeded = await seedAdaptiveProject("p-s5-pool-promotion-guard");
    h.d1.experiments.set("exp-all-promotion-guard", {
      id: "exp-all-promotion-guard",
      project_id: seeded.projectId,
      pool: "all",
      name: "all-pool evidence",
      state: "completed",
      scope: "request",
      control_selector: "static:baseline",
      treatment_policy_version: seeded.policy.version,
      treatment_policy_hash: seeded.policy.docHash,
      allocation_bps: 5000,
      guardrails: "{}",
      created_by_key_id: null,
      created_at: 1,
      started_at: 2,
      stopped_at: 3,
      stopped_reason: "complete",
      updated_at: 3,
    });
    const response = await adaptiveAdminRequest(h.env, seeded.adminKey, "/promotions/accept", {
      method: "POST",
      body: JSON.stringify({
        pool: "glm",
        alias: "glm-5.3-flash",
        evidence_source: "stage4_experiment",
        evidence_id: "exp-all-promotion-guard",
        reason: "must reject cross-pool evidence",
      }),
    });
    expect(response.status).toBe(403);
    expect(h.d1.adaptiveAudit.some((row) => row.action === "model_promotion_accepted")).toBe(false);
    const shadow = await adaptiveAdminRequest(h.env, seeded.adminKey, "/promotions/accept", {
      method: "POST",
      body: JSON.stringify({ pool: "glm", alias: "glm-5.3-flash", evidence_source: "shadow_report", reason: "must reject unscoped shadows" }),
    });
    expect(shadow.status).toBe(403);
  });

  it("accepts adaptive feedback idempotently and rejects conflicting replay", async () => {
    const seeded = await seedAdaptiveProject("p-s5-feedback");
    seedAdaptiveRun(h.d1, seeded.projectId, "arun-seed");
    seedAdaptiveObservation(h.d1, seeded.projectId, "req-feedback");
    const body = {
      request_id: "req-feedback",
      signal_type: "rating",
      reward: 0.75,
      validator_version: "v1",
      idempotency_key: "feedback-idem",
    };
    expect((await feedbackRequest(h.env, seeded.feedbackKey, body)).status).toBe(202);
    const replay = await feedbackRequest(h.env, seeded.feedbackKey, body);
    expect(replay.status).toBe(200);
    expect(await readJson<{ replay?: boolean }>(replay)).toMatchObject({ replay: true });
    expect(
      (await feedbackRequest(h.env, seeded.feedbackKey, { ...body, reward: -0.5 })).status,
    ).toBe(409);
  });

  it("binds named-pool feedback to its stored run and denies a relabeled observation", async () => {
    const seeded = await seedAdaptiveProject("p-s5-pool-feedback");
    seedAdaptiveRun(h.d1, seeded.projectId, "arun-named-feedback", { pool: "glm" });
    seedAdaptiveRun(h.d1, seeded.projectId, "arun-all-feedback", { pool: "all" });
    seedAdaptiveObservation(h.d1, seeded.projectId, "req-named-feedback", {
      pool: "glm", runId: "arun-named-feedback",
    });
    seedAdaptiveObservation(h.d1, seeded.projectId, "req-relabeled-feedback", {
      pool: "glm", runId: "arun-all-feedback",
    });
    const body = {
      request_id: "req-named-feedback", signal_type: "rating",
      reward: 0.5, validator_version: "v1",
    };
    expect((await feedbackRequest(h.env, seeded.feedbackKey, body)).status).toBe(202);
    expect(h.d1.adaptiveOutcomes.get(`${seeded.projectId}:req-named-feedback:rating`))
      .toMatchObject({ pool: "glm", run_id: "arun-named-feedback" });
    expect((await feedbackRequest(h.env, seeded.feedbackKey, body)).status).toBe(200);
    expect((await feedbackRequest(h.env, seeded.feedbackKey, {
      ...body, request_id: "req-relabeled-feedback",
    })).status).toBe(403);
    expect(h.d1.adaptiveOutcomes.has(`${seeded.projectId}:req-relabeled-feedback:rating`)).toBe(false);
  });
});

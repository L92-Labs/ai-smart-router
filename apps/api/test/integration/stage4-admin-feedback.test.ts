/**
 * Stage-4 admin + feedback API integration tests (ADR-0010 D3/D4):
 * authorization, strict schemas, draft/publish/rollback atomicity and
 * audit linkage, KV invalidation (and its failure being harmless),
 * experiment lifecycle, guardrail evaluation, feedback idempotency and
 * project isolation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adminRequest,
  chatRequest,
  feedbackRequest,
  makeEnv,
  readJson,
  seedKey,
  seedPolicyDocument,
  seedProject,
  type TestHarness,
} from "../helpers";
import { FakeKV } from "../fakes";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { policySnapshotKey } from "../../src/policy/loader";
import { D1PolicyAdminStore } from "../../src/admin/store";
import { D1ExperimentStore } from "../../src/experiments/store";
import { GUARDRAIL_SWEEP_BATCH, runGuardrailSweep } from "../../src/experiments/sweep";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => vi.restoreAllMocks());

const V2_DOC = { ...DEFAULT_POLICY, version: "v2" };
const V3_DOC = DEFAULT_POLICY;
const V6_DOC = { ...DEFAULT_POLICY, version: "v6", modeWeights: { wq: 1, wc: 10, wl: 0.15, wr: 0.5 } };

const GUARDRAILS = {
  schema: 1,
  minSample: 20,
  qualityMargin: 0.05,
  maxErrorRateDelta: 0.05,
  maxP95RegressionPct: 20,
  treatmentSpendCapMicrousd: 1_000_000,
};

async function seedProjectWithKeys(id: string): Promise<{ adminKey: string; feedbackKey: string; inferenceKey: string }> {
  await seedProject(h.d1, { id });
  return {
    adminKey: await seedKey(h.d1, id, { role: "admin" }),
    feedbackKey: await seedKey(h.d1, id, { role: "feedback" }),
    inferenceKey: await seedKey(h.d1, id),
  };
}

function reason(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ reason: "integration test", ...overrides });
}

describe("admin authorization and scoping", () => {
  it("requires the admin role", async () => {
    const keys = await seedProjectWithKeys("p-admin-auth");
    for (const key of [keys.inferenceKey, keys.feedbackKey, null]) {
      const res = await adminRequest(h.env, key, "/summary");
      expect(res.status).toBe(key === null ? 401 : 403);
    }
    const ok = await adminRequest(h.env, keys.adminKey, "/summary");
    expect(ok.status).toBe(200);
  });

  it("rejects spoofed router headers", async () => {
    const keys = await seedProjectWithKeys("p-admin-hdrs");
    const res = await adminRequest(h.env, keys.adminKey, "/summary", {
      headers: { "x-router-experiment": "x:treatment" },
    });
    expect(res.status).toBe(400);
  });

  it("summaries are project-scoped and never leak other projects", async () => {
    const a = await seedProjectWithKeys("p-sum-a");
    await seedPolicyDocument(h.d1, "p-sum-a", { document: V3_DOC });
    const b = await seedProjectWithKeys("p-sum-b");
    const summaryA = await readJson<{ policies: Array<{ version: string }> }>(
      await adminRequest(h.env, a.adminKey, "/summary"),
    );
    expect(summaryA.policies.map((p) => p.version)).toContain("v5");
    const summaryB = await readJson<{ policies: Array<{ version: string }> }>(
      await adminRequest(h.env, b.adminKey, "/summary"),
    );
    expect(summaryB.policies).toHaveLength(0);
  });
});

describe("policy draft/publish/rollback", () => {
  it("creates an immutable draft from a fully validated document", async () => {
    const { adminKey } = await seedProjectWithKeys("p-pol");
    const created = await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: V6_DOC, reason: "draft v6" }),
    });
    expect(created.status).toBe(201);
    const body = await readJson<{ version: string; status: string; docHash: string }>(created);
    expect(body.version).toBe("v6");
    expect(body.status).toBe("draft");
    expect(body.docHash).toMatch(/^[0-9a-f]{64}$/);

    const duplicate = await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: V6_DOC, reason: "dup" }),
    });
    expect(duplicate.status).toBe(403);

    const invalid = await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: { schema: 9 }, reason: "bad" }),
    });
    expect(invalid.status).toBe(400);
  });

  it("publishes atomically: retires the old accepted row, keeps exactly one accepted, audits, invalidates KV", async () => {
    const { adminKey } = await seedProjectWithKeys("p-pub");
    const v2 = await seedPolicyDocument(h.d1, "p-pub", { document: V2_DOC });
    // Warm the KV snapshot so invalidation is observable.
    await h.kv.put(policySnapshotKey("p-pub"), '{"stale":true}');
    await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: V6_DOC, reason: "draft v6" }),
    });

    const published = await adminRequest(h.env, adminKey, "/policies/v6/publish", {
      method: "POST",
      body: reason(),
    });
    expect(published.status).toBe(200);
    const pb = await readJson<{ previousHash: string | null; docHash: string }>(published);
    expect(pb.previousHash).toBe(v2.docHash);

    expect(h.d1.policies.get("p-pub:v2")?.status).toBe("retired");
    expect(h.d1.policies.get("p-pub:v6")?.status).toBe("accepted");
    const accepted = [...h.d1.policies.values()].filter((row) => row.project_id === "p-pub" && row.status === "accepted");
    expect(accepted).toHaveLength(1);

    const audit = h.d1.audit.filter((row) => row.project_id === "p-pub" && row.action === "policy_published");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.before_hash).toBe(v2.docHash);
    expect(audit[0]?.after_hash).toBe(pb.docHash);
    expect(audit[0]?.reason).toBe("integration test");
    expect(audit[0]?.actor_key_id).toMatch(/^key-/);

    await vi.waitFor(() => {
      expect(h.kv.rawEntries().has(policySnapshotKey("p-pub"))).toBe(false);
    });
  });

  it("rejects invalid transitions and concurrent-looking mutations", async () => {
    const { adminKey } = await seedProjectWithKeys("p-trans");
    await seedPolicyDocument(h.d1, "p-trans", { document: V2_DOC });

    const publishAccepted = await adminRequest(h.env, adminKey, "/policies/v2/publish", {
      method: "POST",
      body: reason(),
    });
    expect(publishAccepted.status).toBe(403);

    const rollbackDraftMissing = await adminRequest(h.env, adminKey, "/policies/v99/rollback", {
      method: "POST",
      body: reason(),
    });
    expect(rollbackDraftMissing.status).toBe(404);

    const publishUnknown = await adminRequest(h.env, adminKey, "/policies/v99/publish", {
      method: "POST",
      body: reason(),
    });
    expect(publishUnknown.status).toBe(404);
  });

  it("does not append an audit row for a stale duplicate policy transition", async () => {
    await seedProjectWithKeys("p-stale-policy");
    const accepted = await seedPolicyDocument(h.d1, "p-stale-policy", { document: V2_DOC });
    const store = new D1PolicyAdminStore(h.env.DB);
    const ok = await store.acceptAndRetire(
      "p-stale-policy",
      "v2",
      "draft",
      {
        id: "audit-stale-policy",
        projectId: "p-stale-policy",
        actorKeyId: null,
        actorPseudonym: "system",
        action: "policy_published",
        targetType: "policy",
        targetId: "v2",
        beforeHash: accepted.docHash,
        afterHash: accepted.docHash,
        reason: "stale transition",
        createdAt: 1,
      },
      1,
    );
    expect(ok).toBe(false);
    expect(h.d1.audit.some((row) => row.id === "audit-stale-policy")).toBe(false);
    expect(h.d1.policies.get("p-stale-policy:v2")?.status).toBe("accepted");
  });

  it("refuses to publish a stored document whose hash does not match", async () => {
    const { adminKey } = await seedProjectWithKeys("p-hash");
    await seedPolicyDocument(h.d1, "p-hash", { document: V2_DOC });
    // Corrupted draft row: valid JSON, wrong stored hash.
    await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: V6_DOC, reason: "draft v6" }),
    });
    const row = h.d1.policies.get("p-hash:v6");
    if (row === undefined) throw new Error("draft row missing");
    row.doc_hash = "0".repeat(64);
    const res = await adminRequest(h.env, adminKey, "/policies/v6/publish", {
      method: "POST",
      body: reason(),
    });
    expect(res.status).toBe(403);
    expect(h.d1.policies.get("p-hash:v6")?.status).toBe("draft");
  });

  it("rolls back to a prior accepted version without a deployment", async () => {
    const { adminKey } = await seedProjectWithKeys("p-rb");
    const v2 = await seedPolicyDocument(h.d1, "p-rb", { document: V2_DOC });
    await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: V6_DOC, reason: "draft v6" }),
    });
    await adminRequest(h.env, adminKey, "/policies/v6/publish", { method: "POST", body: reason() });

    const rollback = await adminRequest(h.env, adminKey, "/policies/v2/rollback", {
      method: "POST",
      body: reason(),
    });
    expect(rollback.status).toBe(200);
    expect(h.d1.policies.get("p-rb:v2")?.status).toBe("accepted");
    expect(h.d1.policies.get("p-rb:v6")?.status).toBe("retired");
    const audit = h.d1.audit.find((row) => row.project_id === "p-rb" && row.action === "policy_rollback");
    expect(audit?.before_hash).toBeTruthy();
    expect(audit?.after_hash).toBe(v2.docHash);

    // Rolling back to the currently accepted version is rejected.
    const again = await adminRequest(h.env, adminKey, "/policies/v2/rollback", {
      method: "POST",
      body: reason(),
    });
    expect(again.status).toBe(403);
  });

  it("KV invalidation failure is harmless (publish still succeeds)", async () => {
    class FailingDeleteKV extends FakeKV {
      override async delete(): Promise<void> {
        throw new Error("kv unavailable");
      }
    }
    h = makeEnv();
    h.env.CACHE = new FailingDeleteKV() as unknown as KVNamespace;
    // Re-point the harness KV reference used by assertions.
    const { adminKey } = await seedProjectWithKeys("p-kvfail");
    await seedPolicyDocument(h.d1, "p-kvfail", { document: V2_DOC });
    await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: V6_DOC, reason: "draft" }),
    });
    const res = await adminRequest(h.env, adminKey, "/policies/v6/publish", {
      method: "POST",
      body: reason(),
    });
    expect(res.status).toBe(200);
    expect(h.d1.policies.get("p-kvfail:v6")?.status).toBe("accepted");
  });

  it("requires a bounded non-empty reason for every mutation", async () => {
    const { adminKey } = await seedProjectWithKeys("p-reason");
    await seedPolicyDocument(h.d1, "p-reason", { document: V2_DOC });
    for (const bad of [undefined, "", " ".repeat(0), "x".repeat(281), 5]) {
      const body: Record<string, unknown> = { policy: V6_DOC };
      if (bad !== undefined) body.reason = bad;
      const res = await adminRequest(h.env, adminKey, "/policies", {
        method: "POST",
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
    const noReasonPublish = await adminRequest(h.env, adminKey, "/policies", {
      method: "POST",
      body: JSON.stringify({ policy: V6_DOC, reason: "ok" }),
    });
    expect(noReasonPublish.status).toBe(201);
    const missingReason = await adminRequest(h.env, adminKey, "/policies/v6/publish", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(missingReason.status).toBe(400);
  });

  it("never returns stored raw policy JSON unless it re-validates", async () => {
    const { adminKey } = await seedProjectWithKeys("p-getpol");
    await seedPolicyDocument(h.d1, "p-getpol", { document: V2_DOC });
    const good = await readJson<{ documentValid: boolean; document?: unknown }>(
      await adminRequest(h.env, adminKey, "/policies/v2"),
    );
    expect(good.documentValid).toBe(true);
    expect(good.document).toBeTruthy();

    // Corrupt the stored document: metadata only, no document echo.
    const row = h.d1.policies.get("p-getpol:v2");
    if (row === undefined) throw new Error("row missing");
    row.document = '{"schema":1,"broken":true}';
    const bad = await readJson<{ documentValid: boolean; document?: unknown }>(
      await adminRequest(h.env, adminKey, "/policies/v2"),
    );
    expect(bad.documentValid).toBe(false);
    expect(bad.document).toBeUndefined();
  });

  it("paginates audit history with bounded limits", async () => {
    const { adminKey } = await seedProjectWithKeys("p-audit");
    await seedPolicyDocument(h.d1, "p-audit", { document: V2_DOC });
    const badLimit = await adminRequest(h.env, adminKey, "/audit?limit=1000");
    expect(badLimit.status).toBe(400);
    const audit = await readJson<{ audit: Array<{ action: string }> }>(
      await adminRequest(h.env, adminKey, "/audit?limit=5"),
    );
    expect(audit.audit.length).toBeLessThanOrEqual(5);
  });
});

describe("experiment lifecycle via admin API", () => {
  async function seedDraftExperiment(projectId: string, adminKey: string): Promise<string> {
    await seedPolicyDocument(h.d1, projectId, { document: V3_DOC });
    const created = await adminRequest(h.env, adminKey, "/experiments", {
      method: "POST",
      body: JSON.stringify({
        name: "exp",
        scope: "request",
        treatment_policy_version: "v5",
        allocation_bps: 5000,
        guardrails: GUARDRAILS,
        reason: "create experiment",
      }),
    });
    expect(created.status).toBe(201);
    return (await readJson<{ experiment: { id: string } }>(created)).experiment.id;
  }

  it("validates strict creation input (allocation bounds, guardrails, unknown fields)", async () => {
    const { adminKey } = await seedProjectWithKeys("p-expval");
    await seedPolicyDocument(h.d1, "p-expval", { document: V3_DOC });
    const base = {
      name: "x",
      scope: "request",
      treatment_policy_version: "v5",
      guardrails: GUARDRAILS,
      reason: "r",
    };
    expect(
      (await adminRequest(h.env, adminKey, "/experiments", {
        method: "POST",
        body: JSON.stringify({ ...base, allocation_bps: 0 }),
      })).status,
    ).toBe(400);
    expect(
      (await adminRequest(h.env, adminKey, "/experiments", {
        method: "POST",
        body: JSON.stringify({ ...base, allocation_bps: 10000 }),
      })).status,
    ).toBe(400);
    expect(
      (await adminRequest(h.env, adminKey, "/experiments", {
        method: "POST",
        body: JSON.stringify({ ...base, allocation_bps: 5000, guardrails: { schema: 1 } }),
      })).status,
    ).toBe(400);
    expect(
      (await adminRequest(h.env, adminKey, "/experiments", {
        method: "POST",
        body: JSON.stringify({ ...base, allocation_bps: 5000, extra: true }),
      })).status,
    ).toBe(400);
    expect(
      (await adminRequest(h.env, adminKey, "/experiments", {
        method: "POST",
        body: JSON.stringify({ ...base, allocation_bps: 5000, treatment_policy_version: "v77" }),
      })).status,
    ).toBe(404);
    // Retired treatment policies cannot anchor a new experiment.
    h.d1.policies.get("p-expval:v5")!.status = "retired";
    expect(
      (await adminRequest(h.env, adminKey, "/experiments", {
        method: "POST",
        body: JSON.stringify({ ...base, allocation_bps: 5000 }),
      })).status,
    ).toBe(403);
  });

  it("draft -> running -> stopped with audit rows at each transition", async () => {
    const { adminKey } = await seedProjectWithKeys("p-life");
    const id = await seedDraftExperiment("p-life", adminKey);

    const started = await adminRequest(h.env, adminKey, `/experiments/${id}/start`, {
      method: "POST",
      body: reason(),
    });
    expect(started.status).toBe(200);

    const restart = await adminRequest(h.env, adminKey, `/experiments/${id}/start`, {
      method: "POST",
      body: reason(),
    });
    expect(restart.status).toBe(403);

    const stopped = await adminRequest(h.env, adminKey, `/experiments/${id}/stop`, {
      method: "POST",
      body: JSON.stringify({ reason: "done", outcome: "completed" }),
    });
    expect(stopped.status).toBe(200);
    expect(h.d1.experiments.get(id)?.state).toBe("completed");

    const actions = h.d1.audit
      .filter((row) => row.project_id === "p-life" && row.target_id === id)
      .map((row) => row.action);
    expect(actions).toEqual(["experiment_created", "experiment_started", "experiment_completed"]);
  });

  it("start refuses when the treatment policy no longer matches", async () => {
    const { adminKey } = await seedProjectWithKeys("p-startcheck");
    const id = await seedDraftExperiment("p-startcheck", adminKey);
    h.d1.policies.get("p-startcheck:v5")!.status = "retired";
    const res = await adminRequest(h.env, adminKey, `/experiments/${id}/start`, {
      method: "POST",
      body: reason(),
    });
    expect(res.status).toBe(403);
    expect(h.d1.experiments.get(id)?.state).toBe("draft");
  });

  it("exposes cross-project experiment ids as plain 404s", async () => {
    const a = await seedProjectWithKeys("p-iso-a");
    const b = await seedProjectWithKeys("p-iso-b");
    const id = await seedDraftExperiment("p-iso-a", a.adminKey);
    const res = await adminRequest(h.env, b.adminKey, `/experiments/${id}/stop`, {
      method: "POST",
      body: reason(),
    });
    expect(res.status).toBe(404);
  });

  it("guardrail evaluate stops a breached experiment and is idempotent", async () => {
    const { adminKey } = await seedProjectWithKeys("p-gr");
    const id = await seedDraftExperiment("p-gr", adminKey);
    await adminRequest(h.env, adminKey, `/experiments/${id}/start`, { method: "POST", body: reason() });

    // Seed evidence directly: both arms at min sample, treatment errors high.
    for (let i = 0; i < 20; i += 1) {
      h.d1.observations.set(`${id}:c-${i}`, {
        experiment_id: id, request_id: `c-${i}`, project_id: "p-gr", pool: "all", cohort: "control",
        policy_version: "v5", model_alias: "glm-5.3", task_class: "general-generation",
        success: 1, error_code: null, duration_ms: 100, estimated_microusd: 10, created_at: i,
      });
      h.d1.observations.set(`${id}:t-${i}`, {
        experiment_id: id, request_id: `t-${i}`, project_id: "p-gr", pool: "all", cohort: "treatment",
        policy_version: "v5", model_alias: "glm-5.3-flash", task_class: "general-generation",
        success: i < 10 ? 0 : 1, error_code: "router_upstream_failure", duration_ms: 100,
        estimated_microusd: 10, created_at: i,
      });
    }

    const status = await readJson<{
      decision: { decision: string; breached: string[] };
      evidence: { control: { n: number }; treatment: { n: number; errorRate: number } };
    }>(await adminRequest(h.env, adminKey, `/experiments/${id}/guardrails`));
    expect(status.decision.decision).toBe("stop");
    expect(status.evidence.control.n).toBe(20);
    expect(status.evidence.treatment.errorRate).toBe(0.5);

    const evaluated = await readJson<{ stopped: boolean; state: string }>(
      await adminRequest(h.env, adminKey, `/experiments/${id}/guardrails/evaluate`, {
        method: "POST",
        body: reason(),
      }),
    );
    expect(evaluated.stopped).toBe(true);
    expect(evaluated.state).toBe("stopped");

    const again = await readJson<{ stopped: boolean; state: string }>(
      await adminRequest(h.env, adminKey, `/experiments/${id}/guardrails/evaluate`, {
        method: "POST",
        body: reason(),
      }),
    );
    expect(again.stopped).toBe(false);
    expect(again.state).toBe("stopped");

    const autostop = h.d1.audit.filter(
      (row) => row.project_id === "p-gr" && row.action === "guardrail_autostop",
    );
    expect(autostop).toHaveLength(1);
  });
});

describe("scheduled guardrail pagination", () => {
  it("evaluates every running experiment beyond the first sweep batch", async () => {
    const total = GUARDRAIL_SWEEP_BATCH + 1;
    for (let i = 0; i < total; i += 1) {
      const id = `exp-page-${String(i).padStart(2, "0")}`;
      h.d1.experiments.set(id, {
        id,
        project_id: `project-page-${i}`,
        pool: "all",
        name: id,
        state: "running",
        scope: "request",
        control_selector: "static:baseline",
        treatment_policy_version: "v5",
        treatment_policy_hash: "a".repeat(64),
        allocation_bps: 5000,
        guardrails: JSON.stringify(GUARDRAILS),
        created_by_key_id: null,
        created_at: i,
        started_at: i + 1,
        stopped_at: null,
        stopped_reason: null,
        updated_at: i + 1,
      });
    }
    const result = await runGuardrailSweep(h.env, 100);
    expect(result).toEqual({ evaluated: total, stopped: 0, failed: 0 });
  });
});

describe("feedback API", () => {
  it("resolves equal-timestamp observations with a deterministic experiment tiebreak", async () => {
    for (const experimentId of ["exp-tie-a", "exp-tie-b"]) {
      h.d1.observations.set(`${experimentId}:req-tie`, {
        experiment_id: experimentId,
        request_id: "req-tie",
        project_id: "p-tie",
        pool: "all",
        cohort: experimentId.endsWith("b") ? "treatment" : "control",
        policy_version: "v5",
        model_alias: "glm-5.3",
        task_class: "general-generation",
        success: 1,
        error_code: null,
        duration_ms: 1,
        estimated_microusd: 1,
        created_at: 1,
      });
    }
    const row = await new D1ExperimentStore(h.env.DB).observationForRequest("p-tie", "req-tie");
    expect(row).toEqual({ experimentId: "exp-tie-b", cohort: "treatment" });
  });

  it("denies inference-only keys and unauthenticated calls", async () => {
    const keys = await seedProjectWithKeys("p-fb-auth");
    const body = {
      request_id: "req-1",
      signal_type: "thumbs",
      reward: 1,
      validator_version: "v1",
    };
    expect((await feedbackRequest(h.env, keys.inferenceKey, body)).status).toBe(403);
    expect((await feedbackRequest(h.env, null, body)).status).toBe(401);
    expect((await feedbackRequest(h.env, keys.feedbackKey, body)).status).toBe(403); // no observation yet, but role passes
    expect((await feedbackRequest(h.env, keys.adminKey, body)).status).toBe(403); // same non-oracular denial
  });

  it("strictly validates the shared schema (no free text, bounded)", async () => {
    const keys = await seedProjectWithKeys("p-fb-schema");
    const cases: Array<[unknown, number]> = [
      [{ request_id: "r", signal_type: "thumbs", reward: 1.5, validator_version: "v" }, 400],
      [{ request_id: "r", signal_type: "essay", reward: 1, validator_version: "v" }, 400],
      [{ request_id: "r", signal_type: "thumbs", reward: 1, validator_version: "v", comment: "great!" }, 400],
      [{ request_id: "", signal_type: "thumbs", reward: 1, validator_version: "v" }, 400],
      [{ request_id: "r", signal_type: "thumbs", reward: "1", validator_version: "v" }, 400],
      ["not-an-object", 400],
    ];
    for (const [body, expected] of cases) {
      const res = await feedbackRequest(h.env, keys.feedbackKey, body);
      expect(res.status).toBe(expected);
    }
    const tooLarge = await feedbackRequest(h.env, keys.feedbackKey, {
      request_id: "r",
      signal_type: "thumbs",
      reward: 1,
      validator_version: "x".repeat(65),
    });
    expect(tooLarge.status).toBe(400);
  });

  it("accepts, replays, and conflicts idempotently for enrolled requests", async () => {
    const keys = await seedProjectWithKeys("p-fb-flow");
    // Enroll a request through a running experiment.
    await seedPolicyDocument(h.d1, "p-fb-flow", { document: V3_DOC });
    const created = await adminRequest(h.env, keys.adminKey, "/experiments", {
      method: "POST",
      body: JSON.stringify({
        name: "fb", scope: "request", treatment_policy_version: "v5", allocation_bps: 9999,
        guardrails: GUARDRAILS, reason: "fb experiment",
      }),
    });
    const experimentId = (await readJson<{ experiment: { id: string } }>(created)).experiment.id;
    await adminRequest(h.env, keys.adminKey, `/experiments/${experimentId}/start`, {
      method: "POST",
      body: reason(),
    });
    const res = await chatRequest(
      h.env,
      keys.inferenceKey,
      { model: "auto:balance", router: { task: "general-generation" }, messages: [{ role: "user", content: "hi" }] },
      { headers: { "x-request-id": "fb-req-1" } },
    );
    expect(res.headers.get("x-router-experiment")).toBe(`${experimentId}:treatment`);
    await res.text();
    await vi.waitFor(() => {
      expect([...h.d1.observations.values()].some((row) => row.request_id === "fb-req-1")).toBe(true);
    });

    const accepted = await feedbackRequest(h.env, keys.feedbackKey, {
      request_id: "fb-req-1",
      signal_type: "thumbs",
      reward: 0.9,
      validator_version: "fb-v1",
      idempotency_key: "fb-key-1",
    });
    expect(accepted.status).toBe(202);
    expect((await readJson<{ accepted: boolean }>(accepted)).accepted).toBe(true);

    const replay = await feedbackRequest(h.env, keys.feedbackKey, {
      request_id: "fb-req-1",
      signal_type: "thumbs",
      reward: 0.9,
      validator_version: "fb-v1",
    });
    expect(replay.status).toBe(200);
    expect((await readJson<{ replay: boolean }>(replay)).replay).toBe(true);

    const conflict = await feedbackRequest(h.env, keys.feedbackKey, {
      request_id: "fb-req-1",
      signal_type: "thumbs",
      reward: -0.5,
      validator_version: "fb-v1",
    });
    expect(conflict.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(conflict)).error.code).toBe(
      "router_feedback_conflict",
    );

    const outcome = [...h.d1.outcomes.values()][0];
    expect(outcome?.experiment_id).toBe(experimentId);
    expect(outcome?.cohort).toBe("treatment");
    expect(outcome?.reward).toBe(0.9);
  });

  it("rejects reuse of an idempotency key for a different request", async () => {
    const keys = await seedProjectWithKeys("p-fb-idem");
    h.d1.experiments.set("exp-fb-idem", {
      id: "exp-fb-idem", project_id: "p-fb-idem", pool: "all", name: "idem", state: "running",
      scope: "request", control_selector: "static:baseline", treatment_policy_version: "v5",
      treatment_policy_hash: "a".repeat(64), allocation_bps: 5000,
      guardrails: JSON.stringify(GUARDRAILS), created_by_key_id: null, created_at: 1,
      started_at: 1, stopped_at: null, stopped_reason: null, updated_at: 1,
    });
    for (const requestId of ["idem-req-a", "idem-req-b"]) {
      h.d1.observations.set(`exp-fb-idem:${requestId}`, {
        experiment_id: "exp-fb-idem", request_id: requestId, project_id: "p-fb-idem", pool: "all",
        cohort: "control", policy_version: "v5", model_alias: "glm-5.3",
        task_class: "general-generation", success: 1, error_code: null,
        duration_ms: 1, estimated_microusd: 1, created_at: 1,
      });
    }
    const first = await feedbackRequest(h.env, keys.feedbackKey, {
      request_id: "idem-req-a", signal_type: "thumbs", reward: 1,
      validator_version: "v1", idempotency_key: "shared-idem",
    });
    expect(first.status).toBe(202);
    const collision = await feedbackRequest(h.env, keys.feedbackKey, {
      request_id: "idem-req-b", signal_type: "thumbs", reward: 1,
      validator_version: "v1", idempotency_key: "shared-idem",
    });
    expect(collision.status).toBe(409);
  });

  it("uses one non-oracular response for missing and cross-project requests", async () => {
    const a = await seedProjectWithKeys("p-fb-a");
    const b = await seedProjectWithKeys("p-fb-b");
    // Seed an observation for A only.
    await seedPolicyDocument(h.d1, "p-fb-a", { document: V3_DOC });
    h.d1.experiments.set("exp-fb", {
      id: "exp-fb", project_id: "p-fb-a", pool: "all", name: "n", state: "running", scope: "request",
      control_selector: "static:baseline", treatment_policy_version: "v5",
      treatment_policy_hash: "h", allocation_bps: 5000,
      guardrails: JSON.stringify(GUARDRAILS), created_by_key_id: null, created_at: 1,
      started_at: 1, stopped_at: null, stopped_reason: null, updated_at: 1,
    });
    h.d1.observations.set("exp-fb:req-shared", {
      experiment_id: "exp-fb", request_id: "req-shared", project_id: "p-fb-a", pool: "all", cohort: "control",
      policy_version: "v5", model_alias: "glm-5.3", task_class: "general-generation",
      success: 1, error_code: null, duration_ms: 1, estimated_microusd: 1, created_at: 1,
    });

    const missing = await feedbackRequest(h.env, a.feedbackKey, {
      request_id: "req-none", signal_type: "thumbs", reward: 1, validator_version: "v",
    });
    const crossProject = await feedbackRequest(h.env, b.feedbackKey, {
      request_id: "req-shared", signal_type: "thumbs", reward: 1, validator_version: "v",
    });
    expect(missing.status).toBe(403);
    expect(crossProject.status).toBe(403);
    // One non-oracular response: identical code and message; only the
    // per-request request_id differs.
    const missingBody = await readJson<{ error: { code: string; message: string } }>(missing);
    const crossBody = await readJson<{ error: { code: string; message: string } }>(crossProject);
    expect(missingBody.error.code).toBe(crossBody.error.code);
    expect(missingBody.error.message).toBe(crossBody.error.message);

    const own = await feedbackRequest(h.env, a.feedbackKey, {
      request_id: "req-shared", signal_type: "thumbs", reward: 1, validator_version: "v",
    });
    expect(own.status).toBe(202);
  });
});

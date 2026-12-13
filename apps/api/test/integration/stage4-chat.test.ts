/**
 * Stage-4 chat-pipeline integration tests (ADR-0010 D2): deterministic
 * cohort enrollment on /v1/chat/completions through the real Hono app
 * with fakes — header contract, control/treatment routing behavior,
 * hard-filter preservation, observation persistence/idempotency, and
 * every exclusion/fail-closed path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatRequest,
  makeEnv,
  readJson,
  seedKey,
  seedPolicyDocument,
  seedProject,
  type TestHarness,
} from "../helpers";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { cohortBucket } from "../../src/experiments/assign";
import { canonicalJson } from "../../src/util/canonical";
import { MODEL_POOLS } from "@ai-smart-router/shared";

const SECRET = "test-only-derivation-key";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => vi.restoreAllMocks());

/** Treatment policy: accepted v3 with cost-heavy Balance weights. */
const TREATMENT_DOC = { ...DEFAULT_POLICY, version: "v3", modeWeights: { wq: 1, wc: 10, wl: 0.15, wr: 0.5 } };

const GUARDRAILS = {
  schema: 1,
  minSample: 20,
  qualityMargin: 0.05,
  maxErrorRateDelta: 0.05,
  maxP95RegressionPct: 20,
  treatmentSpendCapMicrousd: 1_000_000,
};

interface SeededExperiment {
  projectId: string;
  adminKey: string;
  inferenceKey: string;
  experimentId: string;
}

async function seedRunningExperiment(
  scope: "request" | "session",
  allocationBps = 5000,
  pool: "all" | "glm" | "openai" | "anthropic" = "all",
): Promise<SeededExperiment> {
  const projectId = await seedProject(h.d1, { id: `p-s4-${scope}-${allocationBps}` });
  await seedPolicyDocument(h.d1, projectId, { document: TREATMENT_DOC });
  const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
  const inferenceKey = await seedKey(h.d1, projectId);
  const { adminRequest } = await import("../helpers");
  const created = await adminRequest(h.env, adminKey, "/experiments", {
    method: "POST",
    body: JSON.stringify({
      name: `exp-${scope}`,
      pool,
      scope,
      treatment_policy_version: "v3",
      allocation_bps: allocationBps,
      guardrails: GUARDRAILS,
      reason: "integration test experiment",
    }),
  });
  if (created.status !== 201) throw new Error(`experiment create failed: ${created.status}`);
  const body = await readJson<{ experiment: { id: string } }>(created);
  const started = await adminRequest(
    h.env,
    adminKey,
    `/experiments/${body.experiment.id}/start`,
    { method: "POST", body: JSON.stringify({ reason: "start for test" }) },
  );
  if (started.status !== 200) throw new Error(`experiment start failed: ${started.status}`);
  return { projectId, adminKey, inferenceKey, experimentId: body.experiment.id };
}

/** Find a server-owned assignment nonce whose bucket lands in an arm. */
async function assignmentNonceForCohort(
  projectId: string,
  experimentId: string,
  allocationBps: number,
  cohort: "control" | "treatment",
  prefix: string,
): Promise<string> {
  for (let i = 0; i < 60_000; i += 1) {
    const id = `${prefix}-${i}`;
    const bucket = await cohortBucket(SECRET, projectId, experimentId, id);
    const lands = bucket < allocationBps ? "treatment" : "control";
    if (lands === cohort) return id;
  }
  throw new Error("no assignment nonce found for cohort");
}

function forceNextAssignmentNonce(nonce: string): void {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(nonce);
}

const BASE_BODY = {
  model: "auto:balance",
  router: { task: "general-generation" },
  messages: [{ role: "user" as const, content: "hi" }],
};

function chatWithId(key: string, requestId: string, body: unknown = BASE_BODY): Promise<Response> {
  return chatRequest(h.env, key, body, {
    headers: { "x-request-id": requestId },
  });
}

function observationsFor(experimentId: string) {
  return [...h.d1.observations.values()].filter((row) => row.experiment_id === experimentId);
}

describe("stage 4 chat cohort enrollment", () => {
  it("isolates named-pool cohorts and observations from other pools", async () => {
    const seeded = await seedRunningExperiment("request", 5000, "openai");
    const nonce = await assignmentNonceForCohort(seeded.projectId, seeded.experimentId, 5000, "control", "pool");
    forceNextAssignmentNonce(nonce);
    const control = await chatWithId(seeded.inferenceKey, "pool-control", {
      ...BASE_BODY, router: { ...BASE_BODY.router, pool: "openai" },
    });
    expect(control.status).toBe(200);
    expect(control.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:control`);
    expect(control.headers.get("x-router-model")).toBe(MODEL_POOLS.openai.baseline);
    await control.text();
    await vi.waitFor(() => expect(observationsFor(seeded.experimentId)).toHaveLength(1));
    expect(observationsFor(seeded.experimentId)[0]?.pool).toBe("openai");

    const other = await chatWithId(seeded.inferenceKey, "pool-other", {
      ...BASE_BODY, router: { ...BASE_BODY.router, pool: "glm" },
    });
    expect(other.status).toBe(200);
    expect(other.headers.get("x-router-experiment")).toBe("none");
    await other.text();
    expect(observationsFor(seeded.experimentId)).toHaveLength(1);
  });

  it("control cohort forces static:baseline and records a control observation", async () => {
    const seeded = await seedRunningExperiment("request", 5000);
    const assignmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      5000,
      "control",
      "ctl",
    );
    forceNextAssignmentNonce(assignmentNonce);
    const requestId = "caller-control-id";
    const res = await chatWithId(seeded.inferenceKey, requestId);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:control`);
    expect(res.headers.get("x-router-model")).toBe("glm-5.3");
    expect(res.headers.get("x-router-reason")).toBe("static_baseline");
    expect(res.headers.get("x-router-fallback-count")).toBe("0");
    await res.text(); // the observation fires when the body settles
    await vi.waitFor(() => {
      const rows = observationsFor(seeded.experimentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.cohort).toBe("control");
      expect(rows[0]?.model_alias).toBe("glm-5.3");
      expect(rows[0]?.success).toBe(1);
      expect(rows[0]?.request_id).toBe(requestId);
      expect(rows[0]?.estimated_microusd).toBeGreaterThan(0);
    });
  });

  it("keeps structured streaming control on the literal static baseline", async () => {
    const seeded = await seedRunningExperiment("request", 5_000);
    const assignmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      5_000,
      "control",
      "structured-control",
    );
    forceNextAssignmentNonce(assignmentNonce);
    h.upstream.behavior = () =>
      new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });

    const res = await chatWithId(seeded.inferenceKey, "structured-control-request", {
      ...BASE_BODY,
      stream: true,
      response_format: { type: "json_object" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:control`);
    expect(res.headers.get("x-router-model")).toBe("glm-5.3");
    expect(res.headers.get("x-router-reason")).toBe("static_baseline");
    await res.text();
    await vi.waitFor(() => {
      expect(observationsFor(seeded.experimentId)[0]).toMatchObject({
        cohort: "control",
        model_alias: "glm-5.3",
      });
    });
  });

  it("records an enrolled control failure that occurs before provider attempts", async () => {
    const seeded = await seedRunningExperiment("request", 5000);
    const assignmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      5000,
      "control",
      "early-failure",
    );
    forceNextAssignmentNonce(assignmentNonce);
    const requestId = "caller-early-failure";
    const res = await chatWithId(seeded.inferenceKey, requestId, {
      ...BASE_BODY,
      max_tokens: 1_000_000,
    });
    expect(res.status).toBe(400);
    await res.text();
    await vi.waitFor(() => {
      const row = observationsFor(seeded.experimentId).find(
        (candidate) => candidate.request_id === requestId,
      );
      expect(row?.cohort).toBe("control");
      expect(row?.success).toBe(0);
      expect(row?.error_code).toBe("router_validation_failed");
    });
  });

  it("treatment cohort runs the accepted treatment policy normally", async () => {
    const seeded = await seedRunningExperiment("request", 5000);
    const assignmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      5000,
      "treatment",
      "trt",
    );
    forceNextAssignmentNonce(assignmentNonce);
    const requestId = "caller-treatment-id";
    const res = await chatWithId(seeded.inferenceKey, requestId);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:treatment`);
    // v3 cost-heavy Balance weights route known traffic to the flash model.
    expect(res.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(res.headers.get("x-router-policy-version")).toBe("v3");
    expect(res.headers.get("x-router-reason")).toBe("mode_scored");
    await res.text();
    await vi.waitFor(() => {
      const rows = observationsFor(seeded.experimentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.cohort).toBe("treatment");
      expect(rows[0]?.model_alias).toBe("glm-5.3-flash");
      expect(rows[0]?.policy_version).toBe("v3");
    });
  });

  it("assignment is deterministic and observations are idempotent per request id", async () => {
    const seeded = await seedRunningExperiment("request", 5000);
    const assignmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      5000,
      "treatment",
      "idem",
    );
    forceNextAssignmentNonce(assignmentNonce);
    forceNextAssignmentNonce(assignmentNonce);
    const requestId = "caller-idempotent-id";
    const first = await chatWithId(seeded.inferenceKey, requestId);
    const second = await chatWithId(seeded.inferenceKey, requestId);
    expect(first.headers.get("x-router-experiment")).toBe(second.headers.get("x-router-experiment"));
    await first.text();
    await second.text();
    await vi.waitFor(() => {
      const rows = observationsFor(seeded.experimentId).filter(
        (row) => row.request_id === requestId,
      );
      expect(rows).toHaveLength(1);
    });
  });

  it("does not let a caller-selected request id determine the request-scope arm", async () => {
    const seeded = await seedRunningExperiment("request", 5000);
    const controlNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      5000,
      "control",
      "server-control",
    );
    const treatmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      5000,
      "treatment",
      "server-treatment",
    );
    forceNextAssignmentNonce(controlNonce);
    const first = await chatWithId(seeded.inferenceKey, "same-caller-id");
    forceNextAssignmentNonce(treatmentNonce);
    const second = await chatWithId(seeded.inferenceKey, "same-caller-id");
    expect(first.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:control`);
    expect(second.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:treatment`);
    await first.text();
    await second.text();
  });

  it("session scope: caller session-id churn cannot change the principal cohort", async () => {
    const seeded = await seedRunningExperiment("session", 5000);
    const headers = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      const res = await chatWithId(
        seeded.inferenceKey,
        `sess-req-${i}`,
        { ...BASE_BODY, router: { task: "general-generation", session_id: `caller-session-${i}` } },
      );
      expect(res.status).toBe(200);
      headers.add(res.headers.get("x-router-experiment") ?? "none");
    }
    expect(headers.size).toBe(1);
    expect([...headers][0]).toMatch(/:(control|treatment)$/);
  });

  it("session scope without a session id falls to control", async () => {
    const seeded = await seedRunningExperiment("session", 9999);
    const res = await chatWithId(seeded.inferenceKey, "nosess-1");
    expect(res.status).toBe(200);
    // 9999 bps means virtually every subject is treatment; without a
    // session id the request must still land in control.
    expect(res.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:control`);
    expect(res.headers.get("x-router-model")).toBe("glm-5.3");
  });

  it("kill switch bypasses the experiment entirely (header none, static baseline)", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    const treatmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      9999,
      "treatment",
      "kill",
    );
    forceNextAssignmentNonce(treatmentNonce);
    const res = await chatWithId(seeded.inferenceKey, "kill-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:treatment`);

    h = makeEnv({ ROUTER_KILL_SWITCH: "on" });
    const reseeded = await seedRunningExperiment("request", 9999);
    const killed = await chatWithId(reseeded.inferenceKey, "kill-2");
    expect(killed.status).toBe(200);
    expect(killed.headers.get("x-router-experiment")).toBe("none");
    expect(killed.headers.get("x-router-model")).toBe("glm-5.3");
    expect(killed.headers.get("x-router-reason")).toBe("kill_switch_static");
  });

  it("explicit static:baseline and concrete-model requests are never enrolled", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    const explicitStatic = await chatWithId(seeded.inferenceKey, "static-1", {
      ...BASE_BODY,
      model: "static:baseline",
    });
    expect(explicitStatic.headers.get("x-router-experiment")).toBe("none");
    expect(explicitStatic.headers.get("x-router-reason")).toBe("static_baseline");

    const concrete = await chatWithId(seeded.inferenceKey, "concrete-1", {
      ...BASE_BODY,
      model: "glm-5.3-flash",
    });
    expect(concrete.headers.get("x-router-experiment")).toBe("none");
    expect(concrete.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(concrete.headers.get("x-router-reason")).toBe("explicit_model");
  });

  it("high-risk and tool/side-effect requests are not enrolled (no treatment)", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    const highRisk = await chatWithId(seeded.inferenceKey, "risk-1", {
      ...BASE_BODY,
      router: { task: "general-generation", risk: "high" },
    });
    expect(highRisk.status).toBe(200);
    expect(highRisk.headers.get("x-router-experiment")).toBe("none");
    expect(highRisk.headers.get("x-router-reason")).toBe("mode_scored");

    const tools = await chatWithId(seeded.inferenceKey, "tools-1", {
      ...BASE_BODY,
      tools: [
        {
          type: "function",
          function: {
            name: "noop",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        },
      ],
    });
    expect(tools.status).toBe(200);
    expect(tools.headers.get("x-router-experiment")).toBe("none");
  });

  it("experiments are project-isolated: another project's requests enroll nowhere", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    const otherProject = await seedProject(h.d1, { id: "p-s4-other" });
    const otherKey = await seedKey(h.d1, otherProject);
    // Same request id, different authenticated project: no enrollment.
    const res = await chatWithId(otherKey, "iso-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe("none");
    expect(observationsFor(seeded.experimentId)).toHaveLength(0);
  });

  it("missing derivation key disables enrollment (fail closed, routing intact)", async () => {
    h = makeEnv({ ROUTER_DERIVATION_KEY: undefined });
    const seeded = await seedRunningExperiment("request", 9999);
    const res = await chatWithId(seeded.inferenceKey, "nokey-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe("none");
    expect(res.headers.get("x-router-reason")).toBe("mode_scored");
    await Promise.resolve();
    expect(observationsFor(seeded.experimentId)).toHaveLength(0);
  });

  it("invalid persisted guardrails stop assignment without breaking chat", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    const row = h.d1.experiments.get(seeded.experimentId);
    if (row === undefined) throw new Error("experiment missing");
    row.guardrails = canonicalJson({ schema: 1, minSample: "broken" });
    const res = await chatWithId(seeded.inferenceKey, "badgr-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe("none");
  });

  it("treatment policy retirement stops assignment (no experiment path)", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    const policyRow = h.d1.policies.get(`${seeded.projectId}:v3`);
    if (policyRow === undefined) throw new Error("treatment policy missing");
    policyRow.status = "retired";
    const res = await chatWithId(seeded.inferenceKey, "retired-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe("none");
  });

  it("async observation failure is harmless to the response", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    h.d1.failObservations = true;
    const assignmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      9999,
      "treatment",
      "obsfail",
    );
    forceNextAssignmentNonce(assignmentNonce);
    const requestId = "caller-observation-failure";
    const res = await chatWithId(seeded.inferenceKey, requestId);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:treatment`);
    expect(await res.text()).toContain("completion");
  });

  it("streaming treatment responses pass through with the experiment header", async () => {
    const seeded = await seedRunningExperiment("request", 9999);
    const assignmentNonce = await assignmentNonceForCohort(
      seeded.projectId,
      seeded.experimentId,
      9999,
      "treatment",
      "stream",
    );
    forceNextAssignmentNonce(assignmentNonce);
    const requestId = "caller-stream-id";
    const encoder = new TextEncoder();
    h.upstream.behavior = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("data: chunk\n\n"));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const res = await chatWithId(seeded.inferenceKey, requestId, { ...BASE_BODY, stream: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-experiment")).toBe(`${seeded.experimentId}:treatment`);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const text = await res.text();
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("serves both experiment arms end to end", async () => {
    // Exact 1/9999 basis-point boundaries are proven without probabilistic
    // nonce search in experiment-assign.test.ts. Integration uses 50/50 so
    // coverage instrumentation cannot turn a correctness check into a flake.
    const wide = await seedRunningExperiment("request", 5000);
    const treatmentNonce = await assignmentNonceForCohort(
      wide.projectId,
      wide.experimentId,
      5000,
      "treatment",
      "wide",
    );
    const controlNonce = await assignmentNonceForCohort(
      wide.projectId,
      wide.experimentId,
      5000,
      "control",
      "wide",
    );
    forceNextAssignmentNonce(treatmentNonce);
    const t = await chatWithId(wide.inferenceKey, "caller-wide-treatment");
    forceNextAssignmentNonce(controlNonce);
    const c = await chatWithId(wide.inferenceKey, "caller-wide-control");
    expect(t.headers.get("x-router-experiment")).toBe(`${wide.experimentId}:treatment`);
    expect(c.headers.get("x-router-experiment")).toBe(`${wide.experimentId}:control`);
  });

  it("caller cannot spoof cohort headers (forbidden inbound x-router-*)", async () => {
    const seeded = await seedRunningExperiment("request", 5000);
    const res = await chatRequest(h.env, seeded.inferenceKey, BASE_BODY, {
      headers: { "x-router-experiment": "exp-evil:treatment" },
    });
    expect(res.status).toBe(400);
    expect((await readJson<{ error: { code: string } }>(res)).error.code).toBe("router_forbidden_header");
  });
});

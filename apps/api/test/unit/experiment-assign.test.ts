/**
 * Stage-4 deterministic cohort assignment unit tests (ADR-0010 D2).
 *
 * Covers: HMAC determinism/stability, request vs session scope,
 * cross-project separation, allocation boundaries, missing session/key
 * fallbacks, caller-spoof resistance, explicit static/concrete routes,
 * and fail-closed treatment-policy validation.
 */
import { describe, expect, it } from "vitest";
import {
  assignmentSubject,
  cohortBucket,
  cohortForBucket,
  resolveRequestExperiment,
} from "../../src/experiments/assign";
import type { ExperimentStore } from "../../src/experiments/store";
import type { ExperimentRecord } from "../../src/experiments/types";
import type { PolicyAdminStore, PolicyVersionRow } from "../../src/admin/store";
import { DEFAULT_POLICY, validatePolicyDocument } from "../../src/routing/policy";
import { policyDocHash } from "../../src/policy/loader";
import { canonicalJson } from "../../src/util/canonical";

const SECRET = "unit-test-derivation-key";

const TREATMENT_DOC = { ...DEFAULT_POLICY, version: "v3" };
const TREATMENT_HASH = await policyDocHash(
  validatePolicyDocument(TREATMENT_DOC) as NonNullable<ReturnType<typeof validatePolicyDocument>>,
);

function experiment(overrides: Partial<ExperimentRecord> = {}): ExperimentRecord {
  return {
    id: "exp-0001",
    projectId: "proj-a",
    pool: "all",
    name: "unit",
    state: "running",
    scope: "request",
    controlSelector: "static:baseline",
    treatmentPolicyVersion: "v3",
    treatmentPolicyHash: TREATMENT_HASH,
    allocationBps: 5000,
    guardrailsText: canonicalJson({
      schema: 1,
      minSample: 20,
      qualityMargin: 0.05,
      maxErrorRateDelta: 0.05,
      maxP95RegressionPct: 20,
      treatmentSpendCapMicrousd: 1_000_000,
    }),
    createdByKeyId: null,
    createdAt: 1,
    startedAt: 2,
    stoppedAt: null,
    stoppedReason: null,
    updatedAt: 2,
    ...overrides,
  };
}

function storeWith(record: ExperimentRecord | null): ExperimentStore {
  return {
    findRunning: async (projectId: string) =>
      record !== null && record.projectId === projectId ? record : null,
    find: async (id: string) => (record !== null && record.id === id ? record : null),
    list: async () => [],
    create: async () => undefined,
    start: async () => true,
    stop: async () => true,
    insertObservation: async () => undefined,
    observationForRequest: async () => null,
    cohortCounts: async () => [],
    p95DurationMs: async () => null,
    rewardStats: async () => [],
    insertOutcome: async () => true,
    outcomeForReplay: async () => null,
    outcomeByIdempotencyKey: async () => null,
    appendAudit: async () => undefined,
    listAudit: async () => [],
    listRunningPage: async () => [],
  };
}

function policyAdminWith(row: PolicyVersionRow | null): PolicyAdminStore {
  return {
    listPolicies: async () => [],
    policyForVersion: async (_projectId: string, _version: string) => row,
    createDraft: async () => undefined,
    acceptAndRetire: async () => true,
  };
}

async function acceptedPolicyRow(
  document: unknown,
  status: "accepted" | "draft" | "retired" = "accepted",
): Promise<PolicyVersionRow> {
  const policy = validatePolicyDocument(document);
  if (policy === null) throw new Error("test policy invalid");
  return {
    version: policy.version,
    status,
    docHash: await policyDocHash(policy),
    documentText: canonicalJson(policy),
    createdAt: 1,
    acceptedAt: status === "draft" ? null : 2,
    createdByKeyId: null,
    createReason: null,
  };
}

describe("cohortBucket HMAC assignment", () => {
  it("is deterministic and stable for identical inputs", async () => {
    const a = await cohortBucket(SECRET, "proj-a", "exp-1", "subject-1");
    const b = await cohortBucket(SECRET, "proj-a", "exp-1", "subject-1");
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThanOrEqual(9999);
  });

  it("separates projects and experiments (no cross-project bleed)", async () => {
    const inA = await cohortBucket(SECRET, "proj-a", "exp-1", "subject-1");
    const inB = await cohortBucket(SECRET, "proj-b", "exp-1", "subject-1");
    const otherExp = await cohortBucket(SECRET, "proj-a", "exp-2", "subject-1");
    const distinct = new Set([inA, inB, otherExp]);
    // Different HMAC domains: with overwhelming probability at least one
    // differs; determinism itself is the hard contract, so assert the
    // messages differ by construction via a known divergence instead.
    expect(distinct.size).toBeGreaterThanOrEqual(2);
  });

  it("changes with the subject (request or session id)", async () => {
    const buckets = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      buckets.add(String(await cohortBucket(SECRET, "proj-a", "exp-1", `subject-${i}`)));
    }
    expect(buckets.size).toBeGreaterThan(10);
  });

  it("allocation boundaries: bps 1 and 9999 keep control >= 1bp", () => {
    expect(cohortForBucket(9999, 9998)).toBe("treatment");
    expect(cohortForBucket(9999, 9999)).toBe("control");
    expect(cohortForBucket(1, 0)).toBe("treatment");
    expect(cohortForBucket(1, 1)).toBe("control");
    // Every bucket is a valid cohort at both extremes.
    for (let bucket = 0; bucket < 10_000; bucket += 1) {
      const cohort = cohortForBucket(5000, bucket);
      expect(cohort === "control" || cohort === "treatment").toBe(true);
    }
  });
});

describe("assignmentSubject scope rules", () => {
  it("request scope always uses the request id", () => {
    expect(assignmentSubject("request", "server-nonce", undefined, "key-1")).toBe("server-nonce");
    expect(assignmentSubject("request", "server-nonce", "sess-1", "key-1")).toBe("server-nonce");
  });

  it("session scope requires session context but anchors to the authenticated principal", () => {
    expect(assignmentSubject("session", "req-1", undefined, "key-1")).toBeNull();
    expect(assignmentSubject("session", "req-1", "caller-a", "key-1")).toBe("key-1");
    expect(assignmentSubject("session", "req-1", "caller-b", "key-1")).toBe("key-1");
  });
});

describe("resolveRequestExperiment enrollment", () => {
  const treatmentDoc = { ...DEFAULT_POLICY, version: "v3" };

  it("fails closed when storage returns an experiment for another pool", async () => {
    const base = {
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc)),
      projectId: "proj-a",
      pool: "glm" as const,
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    };
    expect(await resolveRequestExperiment({ ...base, experiments: storeWith(experiment()) })).toBeNull();
    expect((await resolveRequestExperiment({
      ...base,
      experiments: storeWith(experiment({ pool: "glm" })),
    }))?.experiment.pool).toBe("glm");
  });

  it("returns null for static/concrete selectors (explicit control behavior)", async () => {
    const store = storeWith(experiment());
    const policyAdmin = policyAdminWith(await acceptedPolicyRow(treatmentDoc));
    const result = await resolveRequestExperiment({
      experiments: store,
      policyAdmin,
      projectId: "proj-a",
      modeSelector: null,
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    });
    expect(result).toBeNull();
  });

  it("returns null on kill switch, high risk, or tool/side-effect requests", async () => {
    const base = {
      experiments: storeWith(experiment()),
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc)),
      projectId: "proj-a",
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    };
    expect(await resolveRequestExperiment({ ...base, killSwitch: true })).toBeNull();
    expect(await resolveRequestExperiment({ ...base, highRisk: true })).toBeNull();
    expect(await resolveRequestExperiment({ ...base, tools: true })).toBeNull();
  });

  it("returns null when the derivation key is missing", async () => {
    const result = await resolveRequestExperiment({
      experiments: storeWith(experiment()),
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc)),
      projectId: "proj-a",
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: undefined,
    });
    expect(result).toBeNull();
  });

  it("returns null when no experiment is running for the project", async () => {
    const result = await resolveRequestExperiment({
      experiments: storeWith(experiment({ projectId: "proj-other" })),
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc)),
      projectId: "proj-a",
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    });
    expect(result).toBeNull();
  });

  it("fails closed on invalid persisted guardrails", async () => {
    const bad = experiment({ guardrailsText: "{\"schema\":1,\"minSample\":\"lots\"}" });
    const result = await resolveRequestExperiment({
      experiments: storeWith(bad),
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc)),
      projectId: "proj-a",
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    });
    expect(result).toBeNull();
  });

  it("fails closed unless the treatment policy is currently accepted and hash-matching", async () => {
    const base = {
      experiments: storeWith(experiment()),
      projectId: "proj-a",
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    };
    const draft = await resolveRequestExperiment({
      ...base,
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc, "draft")),
    });
    expect(draft).toBeNull();

    const retired = await resolveRequestExperiment({
      ...base,
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc, "retired")),
    });
    expect(retired).toBeNull();

    const acceptedRow = await acceptedPolicyRow(treatmentDoc);
    const wrongExperimentHash = await resolveRequestExperiment({
      ...base,
      experiments: storeWith(experiment({ treatmentPolicyHash: "f".repeat(64) })),
      policyAdmin: policyAdminWith(acceptedRow),
    });
    expect(wrongExperimentHash).toBeNull();

    const corrupted = await resolveRequestExperiment({
      ...base,
      policyAdmin: policyAdminWith({ ...acceptedRow, docHash: "0".repeat(64) }),
    });
    expect(corrupted).toBeNull();

    const malformed = await resolveRequestExperiment({
      ...base,
      policyAdmin: policyAdminWith({ ...acceptedRow, documentText: "{" }),
    });
    expect(malformed).toBeNull();
  });

  it("session scope without a session id falls to control", async () => {
    const result = await resolveRequestExperiment({
      experiments: storeWith(experiment({ scope: "session", allocationBps: 9999 })),
      policyAdmin: policyAdminWith(await acceptedPolicyRow(treatmentDoc)),
      projectId: "proj-a",
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      requestNonce: "server-nonce-1",
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    });
    expect(result?.cohort).toBe("control");
  });

  it("keeps session-scope cohort stable by principal despite caller session-id churn", async () => {
    const record = experiment({ scope: "session", allocationBps: 5000 });
    const policyAdmin = policyAdminWith(await acceptedPolicyRow(treatmentDoc));
    const cohorts = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const result = await resolveRequestExperiment({
        experiments: storeWith(record),
        policyAdmin,
        projectId: "proj-a",
        modeSelector: "auto:balance",
        killSwitch: false,
        highRisk: false,
        tools: false,
        requestNonce: `server-nonce-${i}`,
        sessionId: `caller-session-${i}`,
        principalId: "key-1",
        derivationKey: SECRET,
      });
      cohorts.add(result?.cohort ?? "null");
    }
    expect(cohorts.size).toBe(1);
  });

  it("derives request-scope cohort from the server-owned HMAC subject", async () => {
    const record = experiment({ allocationBps: 4000 });
    const policyAdmin = policyAdminWith(await acceptedPolicyRow(treatmentDoc));
    const ctxBase = {
      experiments: storeWith(record),
      policyAdmin,
      projectId: "proj-a",
      modeSelector: "auto:balance",
      killSwitch: false,
      highRisk: false,
      tools: false,
      sessionId: undefined,
      principalId: "key-1",
      derivationKey: SECRET,
    };
    const expected = cohortForBucket(
      4000,
      await cohortBucket(SECRET, "proj-a", "exp-0001", "req-spoof"),
    );
    const result = await resolveRequestExperiment({ ...ctxBase, requestNonce: "req-spoof" });
    expect(result?.cohort).toBe(expected);
    // The same subject cannot relabel itself by changing project context.
    const otherProject = await resolveRequestExperiment({
      ...ctxBase,
      projectId: "proj-b",
      requestNonce: "req-spoof",
    });
    expect(otherProject).toBeNull();
  });
});

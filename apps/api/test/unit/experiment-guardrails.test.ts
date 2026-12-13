/**
 * Stage-4 guardrail engine unit tests (ADR-0010 D5).
 *
 * Covers: quality/error/p95/spend stop rules, minimum-sample gating,
 * exact threshold boundaries, malformed config fail-closed, and the
 * transactional/idempotent stop path (including concurrent stops and
 * the scheduled sweep semantics) via an in-memory store.
 */
import { describe, expect, it } from "vitest";
import { evaluateGuardrails, evaluateExperimentGuardrails, type CohortEvidence } from "../../src/experiments/guardrails";
import {
  parseGuardrails,
  type AuditEventWrite,
  type ExperimentRecord,
  type ExperimentTerminalState,
} from "../../src/experiments/types";
import type { ExperimentStore } from "../../src/experiments/store";
import { canonicalJson } from "../../src/util/canonical";

const GUARDRAILS = {
  schema: 1,
  minSample: 20,
  qualityMargin: 0.1,
  maxErrorRateDelta: 0.05,
  maxP95RegressionPct: 20,
  treatmentSpendCapMicrousd: 100_000,
} as const;

function evidence(overrides: Partial<CohortEvidence> = {}): CohortEvidence {
  return {
    cohort: overrides.cohort ?? "treatment",
    n: 20,
    errors: 0,
    errorRate: 0,
    spendMicrousd: 0,
    p95DurationMs: 100,
    meanReward: 0.5,
    rewardN: 20,
    ...overrides,
  };
}

const CONTROL: CohortEvidence = {
  cohort: "control",
  n: 20,
  errors: 0,
  errorRate: 0,
  spendMicrousd: 0,
  p95DurationMs: 100,
  meanReward: 0.5,
  rewardN: 20,
};

describe("parseGuardrails (strict)", () => {
  it("accepts the exact schema and rejects everything else", () => {
    expect(parseGuardrails(GUARDRAILS)).toEqual(GUARDRAILS);
    expect(parseGuardrails({ ...GUARDRAILS, extra: 1 })).toBeNull();
    expect(parseGuardrails({ ...GUARDRAILS, minSample: undefined })).toBeNull();
    expect(parseGuardrails({ ...GUARDRAILS, schema: 2 })).toBeNull();
    expect(parseGuardrails({ ...GUARDRAILS, minSample: 10.5 })).toBeNull();
    expect(parseGuardrails({ ...GUARDRAILS, minSample: 19 })).toBeNull();
    expect(parseGuardrails({ ...GUARDRAILS, qualityMargin: 1.5 })).toBeNull();
    expect(parseGuardrails({ ...GUARDRAILS, maxP95RegressionPct: -1 })).toBeNull();
    expect(parseGuardrails({ ...GUARDRAILS, treatmentSpendCapMicrousd: 0 })).toBeNull();
    expect(parseGuardrails("nope")).toBeNull();
    expect(parseGuardrails(null)).toBeNull();
  });
});

describe("evaluateGuardrails stop rules", () => {
  it("holds when nothing regresses", () => {
    const decision = evaluateGuardrails(GUARDRAILS, CONTROL, evidence());
    expect(decision).toEqual({ decision: "hold", breached: [] });
  });

  it("stops on quality non-inferiority breach at the exact boundary", () => {
    // margin 0.1: stop only when treatment < control - 0.1 (strictly).
    const atBoundary = evaluateGuardrails(GUARDRAILS, CONTROL, evidence({ meanReward: 0.4 }));
    expect(atBoundary.decision).toBe("hold");
    const beyond = evaluateGuardrails(GUARDRAILS, CONTROL, evidence({ meanReward: 0.399 }));
    expect(beyond.decision).toBe("stop");
    expect(beyond.breached).toContain("quality_noninferiority");
  });

  it("stops on error-rate regression at the exact boundary", () => {
    // delta 0.05: stop only when treatment error - control error > 0.05.
    const atBoundary = evaluateGuardrails(GUARDRAILS, CONTROL, evidence({ errorRate: 0.05 }));
    expect(atBoundary.decision).toBe("hold");
    const beyond = evaluateGuardrails(GUARDRAILS, CONTROL, evidence({ errorRate: 0.0501 }));
    expect(beyond.decision).toBe("stop");
    expect(beyond.breached).toContain("error_rate_regression");
  });

  it("stops on p95 latency regression at the exact boundary", () => {
    // 20% over control p95 of 100ms -> 120 is NOT a breach (strictly >).
    const atBoundary = evaluateGuardrails(GUARDRAILS, CONTROL, evidence({ p95DurationMs: 120 }));
    expect(atBoundary.decision).toBe("hold");
    const beyond = evaluateGuardrails(GUARDRAILS, CONTROL, evidence({ p95DurationMs: 121 }));
    expect(beyond.decision).toBe("stop");
    expect(beyond.breached).toContain("p95_latency_regression");
  });

  it("stops on treatment spend cap breach", () => {
    const atBoundary = evaluateGuardrails(
      GUARDRAILS,
      CONTROL,
      evidence({ spendMicrousd: GUARDRAILS.treatmentSpendCapMicrousd }),
    );
    expect(atBoundary.decision).toBe("hold");
    const beyond = evaluateGuardrails(
      GUARDRAILS,
      CONTROL,
      evidence({ spendMicrousd: GUARDRAILS.treatmentSpendCapMicrousd + 1 }),
    );
    expect(beyond.decision).toBe("stop");
    expect(beyond.breached).toContain("treatment_spend_cap");
  });

  it("missing evidence below the minimum sample cannot stop (or promote)", () => {
    const smallTreatment = evidence({ n: 19, errorRate: 1, p95DurationMs: 10_000, meanReward: -1 });
    const decision = evaluateGuardrails(GUARDRAILS, CONTROL, smallTreatment);
    expect(decision.decision).toBe("hold");

    const smallControl = { ...CONTROL, n: 19 };
    const worse = evaluateGuardrails(GUARDRAILS, smallControl, evidence({ errorRate: 1 }));
    expect(worse.decision).toBe("hold");
  });

  it("null rewards skip the quality rule (missing evidence is not a stop)", () => {
    const decision = evaluateGuardrails(GUARDRAILS, CONTROL, evidence({ meanReward: null }));
    expect(decision.decision).toBe("hold");
  });

  it("requires the minimum outcome sample in both arms before a quality stop", () => {
    const sparseControl = { ...CONTROL, meanReward: 1, rewardN: 1 };
    const sparseTreatment = evidence({ meanReward: -1, rewardN: 1 });
    const decision = evaluateGuardrails(GUARDRAILS, sparseControl, sparseTreatment);
    expect(decision).toEqual({ decision: "hold", breached: [] });
  });

  it("spend cap needs only the treatment arm at minimum sample", () => {
    const noControl = { ...CONTROL, n: 0 };
    const decision = evaluateGuardrails(
      GUARDRAILS,
      noControl,
      evidence({ spendMicrousd: GUARDRAILS.treatmentSpendCapMicrousd + 1 }),
    );
    expect(decision.decision).toBe("stop");
    expect(decision.breached).toEqual(["treatment_spend_cap"]);
  });

  it("reports every breached rule at once", () => {
    const decision = evaluateGuardrails(
      GUARDRAILS,
      CONTROL,
      evidence({ errorRate: 0.5, p95DurationMs: 500, meanReward: 0, spendMicrousd: 10_000_000 }),
    );
    expect(decision.breached).toEqual([
      "quality_noninferiority",
      "error_rate_regression",
      "p95_latency_regression",
      "treatment_spend_cap",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Transactional stop path with an in-memory store.

class MemoryExperimentStore implements ExperimentStore {
  record: ExperimentRecord;
  audit: AuditEventWrite[] = [];
  stops: Array<{ outcome: ExperimentTerminalState; reason: string }> = [];
  evidenceOverride: { control: CohortEvidence; treatment: CohortEvidence } | null = null;
  failStop = false;

  constructor(record: ExperimentRecord) {
    this.record = record;
  }

  async findRunning(): Promise<ExperimentRecord | null> {
    return this.record.state === "running" ? this.record : null;
  }
  async find(): Promise<ExperimentRecord | null> {
    return this.record;
  }
  async list(): Promise<ExperimentRecord[]> {
    return [this.record];
  }
  async create(): Promise<void> {}
  async start(): Promise<boolean> {
    if (this.record.state !== "draft") return false;
    this.record = { ...this.record, state: "running", startedAt: 5 };
    return true;
  }
  async stop(outcome: ExperimentTerminalState, audit: AuditEventWrite): Promise<boolean> {
    if (this.failStop || this.record.state !== "running") return false;
    this.record = {
      ...this.record,
      state: outcome,
      stoppedAt: 9,
      stoppedReason: audit.reason,
    };
    this.stops.push({ outcome, reason: audit.reason });
    return true;
  }
  async insertObservation(): Promise<void> {}
  async observationForRequest() {
    return null;
  }
  async cohortCounts() {
    const { control, treatment } = this.evidenceOverride ?? {
      control: CONTROL,
      treatment: evidence(),
    };
    return [
      {
        cohort: "control" as const,
        n: control.n,
        errors: Math.round(control.errorRate * control.n),
        spendMicrousd: control.spendMicrousd,
      },
      {
        cohort: "treatment" as const,
        n: treatment.n,
        errors: Math.round(treatment.errorRate * treatment.n),
        spendMicrousd: treatment.spendMicrousd,
      },
    ];
  }
  async p95DurationMs(_experimentId: string, cohort: "control" | "treatment") {
    const ev = (this.evidenceOverride ?? { control: CONTROL, treatment: evidence() })[cohort];
    return ev.p95DurationMs;
  }
  async rewardStats() {
    const { control, treatment } = this.evidenceOverride ?? {
      control: CONTROL,
      treatment: evidence(),
    };
    return [
      { cohort: "control" as const, n: control.rewardN, meanReward: control.meanReward ?? 0 },
      { cohort: "treatment" as const, n: treatment.rewardN, meanReward: treatment.meanReward ?? 0 },
    ].filter((row) => row.n > 0);
  }
  async insertOutcome(): Promise<boolean> {
    return true;
  }
  async outcomeForReplay() {
    return null;
  }
  async outcomeByIdempotencyKey() {
    return null;
  }
  async appendAudit(event: AuditEventWrite): Promise<void> {
    this.audit.push(event);
  }
  async listAudit() {
    return [];
  }
  async listRunningPage(
    limit: number,
    after?: { id: string; createdAt: number },
  ): Promise<Array<{ id: string; createdAt: number }>> {
    if (limit < 1 || this.record.state !== "running") return [];
    if (
      after !== undefined &&
      (this.record.createdAt < after.createdAt ||
        (this.record.createdAt === after.createdAt && this.record.id <= after.id))
    ) return [];
    return [{ id: this.record.id, createdAt: this.record.createdAt }];
  }
}

function runningRecord(overrides: Partial<ExperimentRecord> = {}): ExperimentRecord {
  return {
    id: "exp-1",
    projectId: "proj-a",
    pool: "all",
    name: "t",
    state: "running",
    scope: "request",
    controlSelector: "static:baseline",
    treatmentPolicyVersion: "v3",
    treatmentPolicyHash: "h",
    allocationBps: 5000,
    guardrailsText: canonicalJson(GUARDRAILS),
    createdByKeyId: null,
    createdAt: 1,
    startedAt: 2,
    stoppedAt: null,
    stoppedReason: null,
    updatedAt: 2,
    ...overrides,
  };
}

describe("evaluateExperimentGuardrails (transactional stop)", () => {
  it("stops a breached running experiment with a system audit stop", async () => {
    const store = new MemoryExperimentStore(runningRecord());
    store.evidenceOverride = {
      control: CONTROL,
      treatment: evidence({ errorRate: 0.5 }),
    };
    const evaluation = await evaluateExperimentGuardrails(store, "exp-1", 100);
    expect(evaluation.stopped).toBe(true);
    expect(evaluation.state).toBe("stopped");
    expect(evaluation.decision.breached).toContain("error_rate_regression");
    expect(store.record.state).toBe("stopped");
    expect(store.record.stoppedReason).toContain("error_rate_regression");
  });

  it("is idempotent: re-evaluating a stopped experiment mutates nothing", async () => {
    const store = new MemoryExperimentStore(runningRecord());
    store.evidenceOverride = { control: CONTROL, treatment: evidence({ errorRate: 0.5 }) };
    await evaluateExperimentGuardrails(store, "exp-1", 100);
    const stopsBefore = store.stops.length;
    const second = await evaluateExperimentGuardrails(store, "exp-1", 200);
    expect(second.stopped).toBe(false);
    expect(second.state).toBe("stopped");
    expect(store.stops.length).toBe(stopsBefore);
  });

  it("concurrent stops: a lost conditional transition reports no stop", async () => {
    const store = new MemoryExperimentStore(runningRecord());
    store.evidenceOverride = { control: CONTROL, treatment: evidence({ errorRate: 0.5 }) };
    store.failStop = true; // another evaluator wins the transition
    const evaluation = await evaluateExperimentGuardrails(store, "exp-1", 100);
    expect(evaluation.stopped).toBe(false);
    expect(evaluation.decision.decision).toBe("stop");
  });

  it("stops fail-closed on invalid persisted guardrails", async () => {
    const store = new MemoryExperimentStore(
      runningRecord({ guardrailsText: "{\"schema\":1}" }),
    );
    const evaluation = await evaluateExperimentGuardrails(store, "exp-1", 100);
    expect(evaluation.stopped).toBe(true);
    expect(evaluation.decision.breached).toEqual(["invalid_guardrails"]);
    expect(store.record.stoppedReason).toContain("invalid_guardrails");
  });

  it("holds a healthy running experiment without mutation", async () => {
    const store = new MemoryExperimentStore(runningRecord());
    const evaluation = await evaluateExperimentGuardrails(store, "exp-1", 100);
    expect(evaluation.decision.decision).toBe("hold");
    expect(store.record.state).toBe("running");
    expect(store.stops).toHaveLength(0);
  });
});

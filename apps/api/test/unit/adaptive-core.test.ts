import { describe, expect, it } from "vitest";
import type { ChatCompletionRequest } from "@ai-smart-router/shared";
import { buildCostLedger, ledgerTotalMicrousd, parseCostLedger, serializeCostLedger } from "../../src/adaptive/cost";
import { evaluateDrift } from "../../src/adaptive/drift";
import { exploreBucket, holdoutBucket } from "../../src/adaptive/explore";
import {
  evaluateHoldoutGate,
  fitSegmentUtilities,
  splitForHoldoutBps,
  type LearnerSample,
} from "../../src/adaptive/learner";
import { resolveAdaptiveOverlay } from "../../src/adaptive/runtime";
import { segmentComponents, segmentKey } from "../../src/adaptive/segments";
import { D1AdaptiveStore } from "../../src/adaptive/store";
import { executeAdaptiveRun } from "../../src/adaptive/training";
import { DISABLED_ADAPTIVE_CONFIG, type AdaptiveConfig } from "../../src/adaptive/types";
import { extractFeatures } from "../../src/routing/features";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import {
  makeEnv,
  seedAdaptiveConfig,
  seedAdaptiveDeployment,
  seedAdaptiveObservation,
  seedAdaptiveRun,
  seedPromotion,
  seedPolicyDocument,
  seedProject,
  seedSegmentRoute,
} from "../helpers";

const CONFIG: AdaptiveConfig = {
  ...DISABLED_ADAPTIVE_CONFIG,
  enabled: true,
  minTrainSamples: 20,
  minHoldoutSamples: 20,
  qualityMargin: 0.1,
  maxUncertainty: 0.5,
  holdoutBps: 1_000,
  explorationBps: 200,
};

function sample(
  requestId: string,
  options: Partial<Omit<LearnerSample, "requestId">> = {},
): LearnerSample {
  return {
    requestId,
    segmentKey: '["seg","v1","classification","low","text","no","no","0","0","balance"]',
    alias: "glm-5.3-flash",
    isBaseline: false,
    success: true,
    durationMs: 100,
    totalMicrousd: 70,
    reward: 1,
    split: "train",
    ...options,
  };
}

function featuresFor(
  router: ChatCompletionRequest["router"] | null = { task: "classification" },
) {
  return extractFeatures({
    request: {
      model: "auto:balance",
      messages: [{ role: "user", content: "bounded test" }],
      router: router ?? undefined,
    },
    policy: DEFAULT_POLICY,
    routerTotalTimeoutMs: 10_000,
  });
}

describe("adaptive learner and cost gates", () => {
  it("requires the configured train sample floor before confidence", () => {
    const nineteen = Array.from({ length: 19 }, (_, index) => sample(`t-${index}`));
    const twenty = [...nineteen, sample("t-19")];
    const key = nineteen[0]?.segmentKey ?? "";
    expect(fitSegmentUtilities(nineteen, CONFIG).get(key)?.get("glm-5.3-flash")?.confident).toBe(false);
    expect(fitSegmentUtilities(twenty, CONFIG).get(key)?.get("glm-5.3-flash")?.confident).toBe(true);
  });

  it("passes only with quality non-inferiority and at least 20% cost reduction", () => {
    const staticArm = Array.from({ length: 50 }, (_, index) =>
      sample(`s-${index}`, {
        isBaseline: true,
        alias: "glm-5.3",
        segmentKey: null,
        split: "holdout",
        totalMicrousd: 100,
      }),
    );
    const learned = Array.from({ length: 50 }, (_, index) =>
      sample(`l-${index}`, { split: "holdout", totalMicrousd: 70 }),
    );
    const pass = evaluateHoldoutGate([...staticArm, ...learned], CONFIG);
    expect(pass.pass).toBe(true);
    expect(pass.costReductionBps).toBe(3_000);

    const costly = learned.map((row) => ({ ...row, totalMicrousd: 81 }));
    const fail = evaluateHoldoutGate([...staticArm, ...costly], CONFIG);
    expect(fail.pass).toBe(false);
    expect(fail.rejectionCode).toBe("cost_gate");
  });

  it("rejects quality regression even when the learned arm is cheaper", () => {
    const staticArm = Array.from({ length: 50 }, (_, index) =>
      sample(`s-${index}`, { isBaseline: true, segmentKey: null, split: "holdout", totalMicrousd: 100 }),
    );
    const learned = Array.from({ length: 50 }, (_, index) =>
      sample(`l-${index}`, {
        split: "holdout",
        totalMicrousd: 20,
        success: index < 25,
      }),
    );
    expect(evaluateHoldoutGate([...staticArm, ...learned], CONFIG).rejectionCode).toBe(
      "quality_noninferiority",
    );
  });

  it("blocks promotion without labeled outcomes even when all HTTP calls succeed", () => {
    const staticArm = Array.from({ length: 50 }, (_, index) => sample(`s-${index}`, {
      isBaseline: true, segmentKey: null, split: "holdout", totalMicrousd: 100,
      reward: null,
    }));
    const learned = Array.from({ length: 50 }, (_, index) => sample(`l-${index}`, {
      split: "holdout", totalMicrousd: 50, reward: null,
    }));
    expect(evaluateHoldoutGate([...staticArm, ...learned], CONFIG).rejectionCode)
      .toBe("insufficient_quality_evidence");
    expect(fitSegmentUtilities(learned.map((row) => ({ ...row, split: "train" })), CONFIG)
      .get(learned[0].segmentKey ?? "")?.get("glm-5.3-flash")?.confident).toBe(false);
  });

  it("blocks a cheaper route when labeled outcomes regress despite HTTP success", () => {
    const staticArm = Array.from({ length: 50 }, (_, index) => sample(`s-${index}`, {
      isBaseline: true, segmentKey: null, split: "holdout", totalMicrousd: 100,
    }));
    const learned = Array.from({ length: 50 }, (_, index) => sample(`l-${index}`, {
      split: "holdout", totalMicrousd: 20, reward: index < 25 ? 1 : -1,
    }));
    expect(evaluateHoldoutGate([...staticArm, ...learned], CONFIG).rejectionCode)
      .toBe("quality_noninferiority");
  });

  it("accounts for every total-cost component and parses strictly", () => {
    const ledger = buildCostLedger({
      primaryMicrousd: 100,
      retriesFallbacksMicrousd: 40,
      cacheDeltaMicrousd: 3,
      classifierMicrousd: 2,
      shadowAllocMicrousd: 20,
      validationMicrousd: 1,
    });
    expect(ledgerTotalMicrousd(ledger)).toBe(166);
    expect(parseCostLedger(serializeCostLedger(ledger))).toEqual(ledger);
    expect(parseCostLedger('{"schema":1,"primaryMicrousd":-1}')).toBeNull();
  });
});

describe("adaptive assignment and runtime safety", () => {
  it("refuses to resume a named-pool run under the all-pool workflow", async () => {
    const h = makeEnv();
    seedAdaptiveRun(h.d1, "project", "named-run", { pool: "glm", state: "running" });
    const result = await executeAdaptiveRun({
      store: new D1AdaptiveStore(h.env.DB),
      derivationKey: "server-secret",
      projectId: "project",
      runId: "named-run",
      source: "admin",
      nowMs: 1_700_000_000_000,
    });
    expect(result).toMatchObject({ claimStatus: "disabled", decision: "rejected" });
    expect(h.d1.adaptiveRuns.get("named-run")?.state).toBe("running");
  });

  it("does not serve a named-pool run from the legacy deployment head", async () => {
    const h = makeEnv();
    seedAdaptiveRun(h.d1, "project", "named-run", { pool: "glm" });
    seedAdaptiveDeployment(h.d1, "project", "named-run");
    expect(await new D1AdaptiveStore(h.env.DB).findActiveDeployment("project")).toBeNull();
  });

  it("keeps the overlay off when the environment kill switch is off", async () => {
    const h = makeEnv();
    const result = await resolveAdaptiveOverlay({
      store: new D1AdaptiveStore(h.env.DB),
      derivationKey: "server-secret",
      projectId: "p-env-off",
      policyVersion: "v2", policyHash: "b".repeat(64), policyAuthoritative: true,
      nonce: "server-nonce",
      features: featuresFor(),
      mode: "balance",
      liveLearningAllowed: false,
    });
    expect(result).toEqual({ active: false });
    expect(h.d1.statements.some((sql) => sql.includes("adaptive_config"))).toBe(false);
  });

  it("uses only server-owned split/bucket inputs and is deterministic", async () => {
    const args = ["key", "project", "server-generated-split"] as const;
    expect(await splitForHoldoutBps(...args, 2_000)).toBe(
      await splitForHoldoutBps(...args, 2_000),
    );
    expect(
      await holdoutBucket({ derivationKey: "key", projectId: "p", runId: "r", nonce: "server-nonce" }),
    ).toBe(
      await holdoutBucket({ derivationKey: "key", projectId: "p", runId: "r", nonce: "server-nonce" }),
    );
    expect(
      await exploreBucket({
        derivationKey: "key",
        projectId: "p",
        runId: "r",
        segmentKey: "segment",
        nonce: "server-nonce",
      }),
    ).toBeGreaterThanOrEqual(0);
  });

  it("preserves historical all-pool splits and separates named-pool domains", async () => {
    const assignments = await Promise.all(Array.from({ length: 32 }, async (_, index) => {
      const key = `server-owned-${index}`;
      const legacy = await splitForHoldoutBps("secret", "project", key, 5_000);
      const explicitAll = await splitForHoldoutBps("secret", "project", key, 5_000, "all");
      const glm = await splitForHoldoutBps("secret", "project", key, 5_000, "glm");
      expect(explicitAll).toBe(legacy);
      expect(await splitForHoldoutBps("secret", "project", key, 5_000, "glm")).toBe(glm);
      return { legacy, glm };
    }));
    expect(assignments.some(({ legacy, glm }) => legacy !== glm)).toBe(true);
  });

  it("serves a confident accepted candidate but makes revoked candidates safe", async () => {
    const h = makeEnv();
    const projectId = "p-adaptive-runtime";
    const runId = "arun-runtime";
    const features = featuresFor();
    const key = segmentKey(segmentComponents(features, "balance"));
    seedAdaptiveConfig(h.d1, projectId, { enabled: true, holdoutBps: 0, explorationBps: 0 });
    seedAdaptiveRun(h.d1, projectId, runId);
    seedAdaptiveDeployment(h.d1, projectId, runId);
    seedSegmentRoute(h.d1, runId, key);
    seedPromotion(h.d1, projectId, "glm-5.3-flash");
    const store = new D1AdaptiveStore(h.env.DB);
    const input = {
      store,
      derivationKey: "server-secret",
      projectId,
      policyVersion: "v2", policyHash: "b".repeat(64), policyAuthoritative: true,
      nonce: "server-nonce",
      features,
      mode: "balance" as const,
      liveLearningAllowed: true,
    };
    const learned = await resolveAdaptiveOverlay(input);
    expect(learned.active && learned.cohort).toBe("learned");
    expect(learned.active && learned.alias).toBe("glm-5.3-flash");

    seedPromotion(h.d1, projectId, "glm-5.3-flash", { state: "retired" });
    const revoked = await resolveAdaptiveOverlay(input);
    expect(revoked.active && revoked.cohort).toBe("safe");
    expect(revoked.active && revoked.reason).toBe("promotion_revoked");
  });

  it.each([
    ["unknown task", featuresFor({ task: "not-a-task" })],
    ["high risk", featuresFor({ task: "classification", risk: "high" })],
  ])("always keeps %s on the literal safe route", async (_label, features) => {
    const h = makeEnv();
    const projectId = `p-safe-${features.riskClass}-${features.taskClass}`;
    const runId = `arun-${features.riskClass}-${features.taskClass}`;
    const key = segmentKey(segmentComponents(features, "balance"));
    seedAdaptiveConfig(h.d1, projectId, { enabled: true, holdoutBps: 0, explorationBps: 9_999 });
    seedAdaptiveRun(h.d1, projectId, runId);
    seedAdaptiveDeployment(h.d1, projectId, runId);
    seedSegmentRoute(h.d1, runId, key);
    seedPromotion(h.d1, projectId, "glm-5.3-flash");
    seedPromotion(h.d1, projectId, "glm-5.3");
    const result = await resolveAdaptiveOverlay({
      store: new D1AdaptiveStore(h.env.DB),
      derivationKey: "server-secret",
      projectId,
      policyVersion: "v2", policyHash: "b".repeat(64), policyAuthoritative: true,
      nonce: "server-nonce",
      features,
      mode: "balance",
      liveLearningAllowed: true,
    });
    expect(result.active && result.cohort).toBe("safe");
    expect(result.active && result.alias).toBeNull();
  });
});

describe("adaptive D1 evidence and drift", () => {
  it("keyset-pages every same-timestamp adaptive observation exactly once", async () => {
    const h = makeEnv();
    const projectId = "p-page";
    seedAdaptiveRun(h.d1, projectId, "arun-seed");
    for (let index = 0; index < 5; index += 1) {
      seedAdaptiveObservation(h.d1, projectId, `req-${index}`, {
        createdAt: 1_700_000_000_000,
      });
      const row = h.d1.adaptiveObservations.get(`${projectId}:req-${index}`);
      if (row !== undefined) row.adaptive_split_key = `split-${index}`;
    }
    const rows = await new D1AdaptiveStore(h.env.DB, 2, 5).loadAdaptiveEvidence(
      "server-key",
      projectId,
      1_000,
      1_700_000_000_000,
      1_700_000_000_001,
    );
    expect(rows.map((row) => row.requestId)).toEqual([
      "req-0",
      "req-1",
      "req-2",
      "req-3",
      "req-4",
    ]);
  });

  it("holds on missing drift evidence and reverts on bounded regression", () => {
    expect(
      evaluateDrift(
        { n: 19, successes: 0, errorRate: 1 },
        { n: 20, successes: 20, errorRate: 0 },
        { driftMinSamples: 20, driftMaxQualityDrop: 0.05, driftMaxErrorDelta: 0.05 },
      ).decision,
    ).toBe("hold");
    expect(
      evaluateDrift(
        { n: 20, successes: 10, errorRate: 0.5 },
        { n: 20, successes: 20, errorRate: 0 },
        { driftMinSamples: 20, driftMaxQualityDrop: 0.05, driftMaxErrorDelta: 0.05 },
      ),
    ).toEqual({ decision: "revert", breaches: ["success_regression", "error_regression"] });
  });

  it("reverts on labeled quality, latency, or total-cost regression after both arms meet the floor", () => {
    const config = { driftMinSamples: 20, driftMaxQualityDrop: 0.05,
      driftMaxErrorDelta: 0.05, requiredCostReductionBps: 2_000 };
    const staticArm = { n: 25, successes: 25, errorRate: 0, labeledN: 25,
      meanReward: 0.9, p95DurationMs: 100, costPerSuccessMicrousd: 100 };
    const learned = { n: 25, successes: 25, errorRate: 0, labeledN: 25,
      meanReward: 0.7, p95DurationMs: 130, costPerSuccessMicrousd: 90 };
    expect(evaluateDrift(learned, staticArm, config)).toEqual({ decision: "revert",
      breaches: ["labeled_quality_regression", "latency_regression", "cost_regression"] });
    expect(evaluateDrift({ ...learned, labeledN: 19 }, staticArm, {
      ...config, requiredCostReductionBps: undefined,
    }).breaches).toEqual(["latency_regression"]);
  });

  it("materializes an eligible run idempotently without activating traffic", async () => {
    const h = makeEnv();
    const projectId = await seedProject(h.d1, { id: "p-training" });
    await seedPolicyDocument(h.d1, projectId, { document: DEFAULT_POLICY });
    seedAdaptiveConfig(h.d1, projectId, {
      enabled: true,
      minTrainSamples: 20,
      minHoldoutSamples: 20,
      qualityMargin: 0.2,
      maxUncertainty: 0.5,
      holdoutBps: 5_000,
      explorationBps: 0,
      requiredCostReductionBps: 2_000,
    });
    seedPromotion(h.d1, projectId, "glm-5.3-flash");
    const exactSegment = segmentKey(segmentComponents(featuresFor(), "balance"));
    seedAdaptiveRun(h.d1, projectId, "prior-run");
    const splitKeys: { train: string[]; holdout: string[] } = { train: [], holdout: [] };
    for (let index = 0; splitKeys.train.length < 20 || splitKeys.holdout.length < 40; index += 1) {
      const splitKey = `server-split-${index}`;
      const split = await splitForHoldoutBps("training-secret", projectId, splitKey, 5_000);
      if (splitKeys[split].length < (split === "train" ? 20 : 40)) {
        splitKeys[split].push(splitKey);
      }
    }
    const rows = [
      ...splitKeys.train.map((splitKey) => ({ splitKey, baseline: false })),
      ...splitKeys.holdout.slice(0, 20).map((splitKey) => ({ splitKey, baseline: true })),
      ...splitKeys.holdout.slice(20).map((splitKey) => ({ splitKey, baseline: false })),
    ];
    rows.forEach((entry, index) => {
      const requestId = `train-${index}`;
      seedAdaptiveObservation(h.d1, projectId, requestId, {
        runId: "prior-run",
        deploymentId: "prior-deployment",
        cohort: entry.baseline ? "holdout" : "learned",
        alias: entry.baseline ? "glm-5.3" : "glm-5.3-flash",
        segmentKey: exactSegment,
        totalMicrousd: entry.baseline ? 100 : 60,
        createdAt: 1_700_000_000_000,
      });
      const stored = h.d1.adaptiveObservations.get(`${projectId}:${requestId}`);
      if (stored !== undefined) stored.adaptive_split_key = entry.splitKey;
      h.d1.adaptiveOutcomes.set(`${projectId}:${requestId}:task_success`, {
        id: `outcome-${index}`,
        project_id: projectId,
        pool: "all",
        request_id: requestId,
        run_id: "prior-run",
        cohort: entry.baseline ? "holdout" : "learned",
        signal_type: "task_success",
        reward: 1,
        validator_version: "test-v1",
        idempotency_key: null,
        created_at: 1_700_000_000_000,
      });
    });
    const input = {
      store: new D1AdaptiveStore(h.env.DB, 25, 10),
      derivationKey: "training-secret",
      projectId,
      runId: "arun-training",
      source: "admin" as const,
      nowMs: 1_700_000_000_001,
    };
    const first = await executeAdaptiveRun(input);
    expect(first).toMatchObject({
      claimStatus: "claimed",
      decision: "eligible",
      segmentCount: 1,
    });
    expect(h.d1.adaptiveDeployments.size).toBe(0);
    expect(h.d1.adaptiveRuns.get("arun-training")?.state).toBe("eligible");

    const replay = await executeAdaptiveRun({ ...input, nowMs: 1_800_000_000_000 });
    expect(replay.claimStatus).toBe("already_claimed");
    expect(h.d1.adaptiveDeployments.size).toBe(0);
    expect(h.d1.adaptiveAudit.filter((row) => row.action === "adaptive_run_materialized")).toHaveLength(1);
  });
});

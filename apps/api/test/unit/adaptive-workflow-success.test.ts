import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { DISABLED_ADAPTIVE_CONFIG } from "../../src/adaptive/types";
import type { AdaptiveRunParams } from "../../src/adaptive/workflow";
import { makeEnv } from "../helpers";

const training = vi.hoisted(() => ({
  claimAdaptiveRun: vi.fn(),
  loadEvidenceForRun: vi.fn(),
  fitEvidence: vi.fn(),
  evaluateEvidence: vi.fn(),
  gateEvidence: vi.fn(),
  materializeAdaptiveRun: vi.fn(),
  policyEligibleAliases: vi.fn(),
}));

vi.mock("../../src/adaptive/training", async () => ({
  ...await vi.importActual<typeof import("../../src/adaptive/training")>(
    "../../src/adaptive/training",
  ),
  ...training,
}));

import { AdaptivePolicyWorkflow } from "../../src/adaptive/workflow";

const evidenceSummary = {
  adaptiveCount: 2,
  experimentCount: 0,
  trainCount: 1,
  holdoutCount: 1,
  staticHoldoutN: 1,
  learnedHoldoutN: 0,
};

const gateSummary = {
  decision: "eligible" as const,
  rejectionCode: null,
  costReductionBps: 2_500,
  staticQualityLcb: 0.8,
  learnedQualityLcb: 0.8,
  staticErrorRate: 0,
  learnedErrorRate: 0,
  staticP95LatencyMs: 100,
  learnedP95LatencyMs: 90,
  staticCostPerSuccessMicrousd: 100,
  learnedCostPerSuccessMicrousd: 75,
  staticRewardMean: 1,
  learnedRewardMean: 1,
};

function claimed(overrides: Record<string, unknown> = {}) {
  return {
    status: "claimed",
    pool: "all",
    config: { ...DISABLED_ADAPTIVE_CONFIG, enabled: true },
    configHash: "a".repeat(64),
    policyVersion: DEFAULT_POLICY.version,
    policyHash: "b".repeat(64),
    policyDocumentText: JSON.stringify(DEFAULT_POLICY),
    promotedAliases: ["glm-5.3-flash"],
    allowlist: ["glm-5.3", "glm-5.3-flash"],
    windowStart: 1,
    windowEnd: 2,
    runState: "running",
    storedDecision: null,
    ...overrides,
  };
}

function event(): WorkflowEvent<AdaptiveRunParams> {
  return {
    payload: { projectId: "p-workflow", runId: "arun-success", source: "admin" },
  } as WorkflowEvent<AdaptiveRunParams>;
}

function executingStep(visited: string[]): WorkflowStep {
  return {
    do: async <T>(name: string, _config: unknown, callback: () => Promise<T>): Promise<T> => {
      visited.push(name);
      return callback();
    },
  } as WorkflowStep;
}

describe("AdaptivePolicyWorkflow successful orchestration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    training.claimAdaptiveRun.mockResolvedValue(claimed());
    training.loadEvidenceForRun.mockResolvedValue({ samples: [], summary: evidenceSummary });
    training.fitEvidence.mockReturnValue({
      drafts: [{ segmentKey: "segment-a" }],
      summary: { segmentCount: 1, confidentSegments: 1, topSegments: ["segment-a"] },
    });
    training.evaluateEvidence.mockReturnValue({ gate: { pass: true } });
    training.gateEvidence.mockReturnValue(gateSummary);
    training.policyEligibleAliases.mockReturnValue(new Set(["glm-5.3-flash"]));
    training.materializeAdaptiveRun.mockResolvedValue({
      decision: "eligible",
      materialized: true,
    });
  });

  it("executes every durable phase and returns the materialized decision", async () => {
    const visited: string[] = [];
    const workflow = new AdaptivePolicyWorkflow({} as ExecutionContext, makeEnv().env);

    await expect(workflow.run(event(), executingStep(visited))).resolves.toEqual({
      decision: "eligible",
      materialized: true,
    });
    expect(visited).toEqual([
      "snapshot-and-claim",
      "load-evidence",
      "fit",
      "evaluate-holdout",
      "gate",
      "materialize",
    ]);
    expect(training.loadEvidenceForRun).toHaveBeenCalledTimes(5);
    expect(training.fitEvidence).toHaveBeenCalledTimes(3);
    expect(training.evaluateEvidence).toHaveBeenCalledTimes(2);
    expect(training.materializeAdaptiveRun).toHaveBeenCalledOnce();
  });

  it("returns an already completed decision without replaying later phases", async () => {
    training.claimAdaptiveRun.mockResolvedValue(claimed({
      status: "already_claimed",
      runState: "eligible",
      storedDecision: "eligible",
    }));
    const visited: string[] = [];
    const workflow = new AdaptivePolicyWorkflow({} as ExecutionContext, makeEnv().env);

    await expect(workflow.run(event(), executingStep(visited))).resolves.toEqual({
      decision: "eligible",
      materialized: false,
    });
    expect(visited).toEqual(["snapshot-and-claim"]);
  });

  it("returns a non-claim terminal snapshot unchanged", async () => {
    training.claimAdaptiveRun.mockResolvedValue(claimed({
      status: "disabled",
      runState: null,
    }));
    const visited: string[] = [];
    const workflow = new AdaptivePolicyWorkflow({} as ExecutionContext, makeEnv().env);

    const result = await workflow.run(event(), executingStep(visited));
    expect(result).toMatchObject({ status: "disabled" });
    expect(visited).toEqual(["snapshot-and-claim"]);
  });

  it("carries an explicit named pool through every durable phase", async () => {
    training.claimAdaptiveRun.mockResolvedValue(claimed({ pool: "glm" }));
    const namedEvent = {
      payload: { projectId: "p-workflow", runId: "arun-named", source: "admin", pool: "glm" },
    } as WorkflowEvent<AdaptiveRunParams>;
    const workflow = new AdaptivePolicyWorkflow({} as ExecutionContext, makeEnv().env);

    await workflow.run(namedEvent, executingStep([]));
    expect(training.claimAdaptiveRun).toHaveBeenCalledWith(expect.objectContaining({ pool: "glm" }));
    expect(training.loadEvidenceForRun).toHaveBeenCalledTimes(5);
    for (const call of training.loadEvidenceForRun.mock.calls) {
      expect(call[0]).toMatchObject({ pool: "glm", runId: "arun-named" });
      expect(call[1]).toMatchObject({ pool: "glm" });
    }
    expect(training.materializeAdaptiveRun).toHaveBeenCalledWith(
      expect.objectContaining({ pool: "glm" }),
      expect.objectContaining({ pool: "glm" }),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
  });
});

/**
 * Deterministic guardrail engine (ADR-0010 D5).
 *
 * A pure evaluation over per-cohort aggregates: stop only on configured
 * quality non-inferiority breach, error-rate regression, p95 latency
 * regression, or treatment spend cap — and only once the configured
 * minimum sample exists. Missing evidence always produces `hold`, never
 * a stop. Stage 4 has no promotion path, so no evidence can promote
 * anything.
 */
import type { RouterExperimentCohort } from "@ai-smart-router/shared";
import type { ExperimentState, Guardrails } from "./types";
import { parseGuardrails } from "./types";
import type { ExperimentStore } from "./store";

export type GuardrailBreach =
  | "quality_noninferiority"
  | "error_rate_regression"
  | "p95_latency_regression"
  | "treatment_spend_cap"
  | "invalid_guardrails";

export interface GuardrailDecision {
  decision: "hold" | "stop";
  breached: readonly GuardrailBreach[];
}

export interface CohortEvidence {
  cohort: RouterExperimentCohort;
  n: number;
  errors: number;
  errorRate: number;
  spendMicrousd: number;
  p95DurationMs: number | null;
  meanReward: number | null;
  rewardN: number;
}

export interface GuardrailEvaluation {
  experimentId: string;
  state: ExperimentState;
  guardrails: Guardrails | null;
  decision: GuardrailDecision;
  evidence: { control: CohortEvidence; treatment: CohortEvidence } | null;
  /** Present when this call performed the stop transition. */
  stopped: boolean;
}

export const GUARDRAIL_STOP_ACTOR = "system";
const STOP_REASON_MAX = 280;

/** Actor attribution for automated stops (system sweep or operator run). */
export interface GuardrailActor {
  keyId: string | null;
  pseudonym: string;
  /** Bounded prefix (operator reason) prepended to the stop reason. */
  reasonPrefix: string;
}

export const SYSTEM_GUARDRAIL_ACTOR: GuardrailActor = {
  keyId: null,
  pseudonym: GUARDRAIL_STOP_ACTOR,
  reasonPrefix: "",
};

/**
 * Pure stop evaluation. Quality/error/latency rules require the minimum
 * observation sample in BOTH arms (a treatment regression is meaningless
 * without a control baseline); quality independently requires the minimum
 * outcome sample in both arms, and spend requires the treatment arm.
 */
export function evaluateGuardrails(
  guardrails: Guardrails,
  control: CohortEvidence,
  treatment: CohortEvidence,
): GuardrailDecision {
  const breached: GuardrailBreach[] = [];
  const bothArms =
    control.n >= guardrails.minSample && treatment.n >= guardrails.minSample;
  const bothRewardArms =
    control.rewardN >= guardrails.minSample && treatment.rewardN >= guardrails.minSample;

  if (bothArms) {
    if (
      bothRewardArms &&
      control.meanReward !== null &&
      treatment.meanReward !== null &&
      treatment.meanReward < control.meanReward - guardrails.qualityMargin
    ) {
      breached.push("quality_noninferiority");
    }
    if (
      treatment.errorRate - control.errorRate > guardrails.maxErrorRateDelta
    ) {
      breached.push("error_rate_regression");
    }
    if (
      control.p95DurationMs !== null &&
      treatment.p95DurationMs !== null &&
      treatment.p95DurationMs >
        control.p95DurationMs * (1 + guardrails.maxP95RegressionPct / 100)
    ) {
      breached.push("p95_latency_regression");
    }
  }
  if (
    treatment.n >= guardrails.minSample &&
    treatment.spendMicrousd > guardrails.treatmentSpendCapMicrousd
  ) {
    breached.push("treatment_spend_cap");
  }

  return breached.length === 0 ? { decision: "hold", breached: [] } : { decision: "stop", breached };
}

function stopReason(actor: GuardrailActor, breached: readonly GuardrailBreach[]): string {
  return `${actor.reasonPrefix}guardrail breach: ${breached.join(",")}`.slice(0, STOP_REASON_MAX);
}

/**
 * Collect per-cohort evidence from D1 (counts, p95 durations, reward
 * stats). Shared by the stop path and the read-only status endpoint.
 */
export async function collectEvidence(
  store: ExperimentStore,
  experimentId: string,
): Promise<{ control: CohortEvidence; treatment: CohortEvidence }> {
  const [counts, controlP95, treatmentP95, rewards] = await Promise.all([
    store.cohortCounts(experimentId),
    store.p95DurationMs(experimentId, "control"),
    store.p95DurationMs(experimentId, "treatment"),
    store.rewardStats(experimentId),
  ]);
  const evidenceFor = (
    cohort: RouterExperimentCohort,
    p95: number | null,
  ): CohortEvidence => {
    const count = counts.find((row) => row.cohort === cohort);
    const reward = rewards.find((row) => row.cohort === cohort);
    const n = count?.n ?? 0;
    const errors = count?.errors ?? 0;
    return {
      cohort,
      n,
      errors,
      errorRate: n === 0 ? 0 : errors / n,
      spendMicrousd: count?.spendMicrousd ?? 0,
      p95DurationMs: p95,
      meanReward: reward !== undefined && reward.n > 0 ? reward.meanReward : null,
      rewardN: reward?.n ?? 0,
    };
  };
  return {
    control: evidenceFor("control", controlP95),
    treatment: evidenceFor("treatment", treatmentP95),
  };
}

/**
 * Evaluate one experiment against live D1 evidence. Idempotent: a
 * non-running experiment is reported without mutation; a stop transition
 * is a single conditional batch (audit + UPDATE), so concurrent
 * evaluations cannot double-stop.
 */
export async function evaluateExperimentGuardrails(
  store: ExperimentStore,
  experimentId: string,
  nowMs: number,
  actor: GuardrailActor = SYSTEM_GUARDRAIL_ACTOR,
): Promise<GuardrailEvaluation> {
  const experiment = await store.find(experimentId);
  if (experiment === null) {
    throw new Error(`experiment not found: ${experimentId}`);
  }

  if (experiment.state !== "running") {
    return {
      experimentId,
      state: experiment.state,
      guardrails: null,
      decision: { decision: "hold", breached: [] },
      evidence: null,
      stopped: false,
    };
  }

  let guardrailsJson: unknown;
  try {
    guardrailsJson = JSON.parse(experiment.guardrailsText) as unknown;
  } catch {
    guardrailsJson = null;
  }
  const guardrails = parseGuardrails(guardrailsJson);

  if (guardrails === null) {
    // Invalid persisted guardrails: fail closed — stop the experiment.
    const stopped = await store.stop("stopped", {
      id: crypto.randomUUID(),
      projectId: experiment.projectId,
      actorKeyId: actor.keyId,
      actorPseudonym: actor.pseudonym,
      action: "guardrail_autostop",
      targetType: "experiment",
      targetId: experiment.id,
      beforeHash: null,
      afterHash: null,
      reason: stopReason(actor, ["invalid_guardrails"]),
      createdAt: nowMs,
    }, nowMs);
    return {
      experimentId,
      state: stopped ? "stopped" : experiment.state,
      guardrails: null,
      decision: { decision: "stop", breached: ["invalid_guardrails"] },
      evidence: null,
      stopped,
    };
  }

  const evidence = await collectEvidence(store, experimentId);
  const decision = evaluateGuardrails(guardrails, evidence.control, evidence.treatment);

  if (decision.decision === "stop") {
    const stopped = await store.stop("stopped", {
      id: crypto.randomUUID(),
      projectId: experiment.projectId,
      actorKeyId: actor.keyId,
      actorPseudonym: actor.pseudonym,
      action: "guardrail_autostop",
      targetType: "experiment",
      targetId: experiment.id,
      beforeHash: null,
      afterHash: null,
      reason: stopReason(actor, decision.breached),
      createdAt: nowMs,
    }, nowMs);
    return {
      experimentId,
      state: stopped ? "stopped" : experiment.state,
      guardrails,
      decision,
      evidence,
      stopped,
    };
  }

  return { experimentId, state: experiment.state, guardrails, decision, evidence, stopped: false };
}

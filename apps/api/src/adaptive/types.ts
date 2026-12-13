/**
 * Stage-5 adaptive contracts (ADR-0011).
 *
 * Strict, bounded types and parsers shared by the pure modules, the D1
 * store, the training Workflow, the runtime overlay, and the admin
 * surface. Metadata/numeric only — no prompts, completions, session ids,
 * API keys, user identifiers, or free text anywhere in this module's data.
 */
import type { ModelPool, RouterAdaptiveCohort } from "@ai-smart-router/shared";

export type AdaptiveRunSource = "scheduled" | "admin";
export type AdaptiveRunState = "running" | "eligible" | "rejected" | "failed";
export type AdaptiveRunDecision = "eligible" | "rejected";
export type AdaptiveDeploymentState = "inactive" | "active" | "reverted";
export type PromotionState = "accepted" | "retired";
export type PromotionEvidenceSource = "shadow_report" | "stage4_experiment";

export const ADAPTIVE_SAFE_SELECTOR = "static:baseline" as const;
export const ADAPTIVE_CONFIG_SCHEMA = 1;

/** Bounded strict project adaptive configuration (migration 0005 bounds). */
export interface AdaptiveConfig {
  schema: 1;
  enabled: boolean;
  safeSelector: typeof ADAPTIVE_SAFE_SELECTOR;
  minTrainSamples: number;
  minHoldoutSamples: number;
  qualityMargin: number;
  maxUncertainty: number;
  holdoutBps: number;
  explorationBps: number;
  driftMinSamples: number;
  driftMaxQualityDrop: number;
  driftMaxErrorDelta: number;
  requiredCostReductionBps: number;
  retentionDays: number;
}

export const ADAPTIVE_CONFIG_MIN_SAMPLE = 20;
export const ADAPTIVE_CONFIG_MAX_SAMPLE = 1_000_000;
/** The >= 20% cost-per-success reduction gate is also the storage floor. */
export const ADAPTIVE_MIN_COST_REDUCTION_BPS = 2_000;

/** Disabled-by-default configuration used when no row exists (fail closed). */
export const DISABLED_ADAPTIVE_CONFIG: AdaptiveConfig = {
  schema: ADAPTIVE_CONFIG_SCHEMA,
  enabled: false,
  safeSelector: ADAPTIVE_SAFE_SELECTOR,
  minTrainSamples: 100,
  minHoldoutSamples: 50,
  qualityMargin: 0.05,
  maxUncertainty: 0.25,
  holdoutBps: 1_000,
  explorationBps: 200,
  driftMinSamples: 50,
  driftMaxQualityDrop: 0.05,
  driftMaxErrorDelta: 0.05,
  requiredCostReductionBps: ADAPTIVE_MIN_COST_REDUCTION_BPS,
  retentionDays: 90,
};

export interface AdaptiveConfigRow {
  enabled: boolean;
  minTrainSamples: number;
  minHoldoutSamples: number;
  qualityMargin: number;
  maxUncertainty: number;
  holdoutBps: number;
  explorationBps: number;
  driftMinSamples: number;
  driftMaxQualityDrop: number;
  driftMaxErrorDelta: number;
  requiredCostReductionBps: number;
  retentionDays: number;
  updatedAt: number;
}

function intIn(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= min && value <= max ? value : null;
}

function unitInterval(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value >= 0 && value <= 1 ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly validate an admin config update body (unknown fields and
 * out-of-range values reject). The safe selector and the cost-reduction
 * floor are not configurable.
 */
export function parseAdaptiveConfigUpdate(value: unknown): Omit<AdaptiveConfig, "schema" | "safeSelector"> | null {
  if (!isPlainObject(value)) return null;
  const allowed = [
    "enabled",
    "minTrainSamples",
    "minHoldoutSamples",
    "qualityMargin",
    "maxUncertainty",
    "holdoutBps",
    "explorationBps",
    "driftMinSamples",
    "driftMaxQualityDrop",
    "driftMaxErrorDelta",
    "requiredCostReductionBps",
    "retentionDays",
  ] as const;
  for (const key of Object.keys(value)) {
    if (!(allowed as readonly string[]).includes(key)) return null;
  }
  if (typeof value.enabled !== "boolean") return null;
  const minTrainSamples = intIn(value.minTrainSamples, ADAPTIVE_CONFIG_MIN_SAMPLE, ADAPTIVE_CONFIG_MAX_SAMPLE);
  const minHoldoutSamples = intIn(value.minHoldoutSamples, ADAPTIVE_CONFIG_MIN_SAMPLE, ADAPTIVE_CONFIG_MAX_SAMPLE);
  const qualityMargin = unitInterval(value.qualityMargin);
  const maxUncertainty = unitInterval(value.maxUncertainty);
  const holdoutBps = intIn(value.holdoutBps, 0, 9_999);
  const explorationBps = intIn(value.explorationBps, 0, 9_999);
  const driftMinSamples = intIn(value.driftMinSamples, ADAPTIVE_CONFIG_MIN_SAMPLE, ADAPTIVE_CONFIG_MAX_SAMPLE);
  const driftMaxQualityDrop = unitInterval(value.driftMaxQualityDrop);
  const driftMaxErrorDelta = unitInterval(value.driftMaxErrorDelta);
  const requiredCostReductionBps = intIn(
    value.requiredCostReductionBps,
    ADAPTIVE_MIN_COST_REDUCTION_BPS,
    10_000,
  );
  const retentionDays = intIn(value.retentionDays, 7, 365);
  if (
    minTrainSamples === null || minHoldoutSamples === null ||
    qualityMargin === null || maxUncertainty === null ||
    holdoutBps === null || explorationBps === null ||
    driftMinSamples === null || driftMaxQualityDrop === null ||
    driftMaxErrorDelta === null || requiredCostReductionBps === null ||
    retentionDays === null
  ) {
    return null;
  }
  return {
    enabled: value.enabled,
    minTrainSamples,
    minHoldoutSamples,
    qualityMargin,
    maxUncertainty,
    holdoutBps,
    explorationBps,
    driftMinSamples,
    driftMaxQualityDrop,
    driftMaxErrorDelta,
    requiredCostReductionBps,
    retentionDays,
  };
}

/** Normalize a stored row into a config; any invalid value disables. */
export function parseAdaptiveConfigRow(row: AdaptiveConfigRow): AdaptiveConfig {
  const candidate: AdaptiveConfig = {
    schema: ADAPTIVE_CONFIG_SCHEMA,
    enabled: row.enabled === true,
    safeSelector: ADAPTIVE_SAFE_SELECTOR,
    minTrainSamples: row.minTrainSamples,
    minHoldoutSamples: row.minHoldoutSamples,
    qualityMargin: row.qualityMargin,
    maxUncertainty: row.maxUncertainty,
    holdoutBps: row.holdoutBps,
    explorationBps: row.explorationBps,
    driftMinSamples: row.driftMinSamples,
    driftMaxQualityDrop: row.driftMaxQualityDrop,
    driftMaxErrorDelta: row.driftMaxErrorDelta,
    requiredCostReductionBps: row.requiredCostReductionBps,
    retentionDays: row.retentionDays,
  };
  const { schema: _schema, safeSelector: _safeSelector, ...update } = candidate;
  const valid = parseAdaptiveConfigUpdate(update) !== null;
  return valid ? candidate : DISABLED_ADAPTIVE_CONFIG;
}

export interface ModelPromotionRow {
  id: string;
  projectId: string;
  alias: string;
  state: PromotionState;
  evidenceSource: PromotionEvidenceSource;
  evidenceId: string;
  evidenceHash: string;
  evidenceSampleCount: number;
  acceptedByKeyId: string | null;
  acceptedPseudonym: string;
  acceptReason: string;
  retiredByKeyId: string | null;
  retiredPseudonym: string | null;
  retireReason: string | null;
  acceptedAt: number;
  retiredAt: number | null;
  updatedAt: number;
}

export type AdaptiveRejectionCode =
  | "insufficient_evidence"
  | "insufficient_holdout"
  | "quality_noninferiority"
  | "error_regression"
  | "latency_regression"
  | "cost_gate"
  | "no_promoted_candidates"
  | "invalid_evidence"
  | "disabled"
  | "already_claimed";

export interface AdaptiveRunRow {
  id: string;
  projectId: string;
  pool: ModelPool;
  source: AdaptiveRunSource;
  sourcePolicyVersion: string;
  sourcePolicyHash: string;
  state: AdaptiveRunState;
  configSnapshotText: string;
  configHash: string;
  trainWindowStart: number;
  trainWindowEnd: number;
  holdoutWindowStart: number;
  holdoutWindowEnd: number;
  trainCount: number;
  holdoutCount: number;
  staticHoldoutN: number;
  learnedHoldoutN: number;
  staticQualityLcb: number | null;
  learnedQualityLcb: number | null;
  staticRewardMean: number | null;
  learnedRewardMean: number | null;
  staticErrorRate: number | null;
  learnedErrorRate: number | null;
  staticP95LatencyMs: number | null;
  learnedP95LatencyMs: number | null;
  staticCostPerSuccessMicrousd: number | null;
  learnedCostPerSuccessMicrousd: number | null;
  costReductionBps: number | null;
  costComponentsText: string;
  segmentCount: number;
  decision: AdaptiveRunDecision;
  rejectionCode: string | null;
  failureCode: string | null;
  draftHash: string | null;
  createdAt: number;
  finishedAt: number | null;
  updatedAt: number;
}

export interface AdaptiveSegmentRouteRow {
  runId: string;
  segmentKey: string;
  selectedAlias: string;
  safeAlias: string;
  explorationAlias: string | null;
  samplesTrain: number;
  rewardMean: number | null;
  rewardLcb: number | null;
  uncertainty: number;
  successRate: number | null;
  errorRate: number | null;
  p95LatencyMs: number | null;
  costPerSuccessMicrousd: number | null;
  totalCostMicrousd: number;
  confident: boolean;
  createdAt: number;
}

export interface AdaptiveDeploymentRow {
  id: string;
  projectId: string;
  runId: string;
  state: AdaptiveDeploymentState;
  sourcePolicyVersion: string;
  sourcePolicyHash: string;
  previousPolicyVersion: string;
  previousPolicyHash: string;
  activatedByKeyId: string | null;
  activatedPseudonym: string;
  activationReason: string;
  activatedAt: number;
  revertedByKeyId: string | null;
  revertedPseudonym: string | null;
  revertReason: string | null;
  revertedAt: number | null;
  updatedAt: number;
}

/** A named-pool checkpoint. `staged` does not authorize serving. */
export interface AdaptivePoolDeploymentRow {
  id: string;
  projectId: string;
  pool: Exclude<ModelPool, "all">;
  runId: string;
  state: "staged" | "reverted";
  sourcePolicyVersion: string;
  sourcePolicyHash: string;
  previousPolicyVersion: string;
  previousPolicyHash: string;
  stagedByKeyId: string | null;
  stagedPseudonym: string;
  stageReason: string;
  stagedAt: number;
  revertedByKeyId: string | null;
  revertedPseudonym: string | null;
  revertReason: string | null;
  revertedAt: number | null;
  updatedAt: number;
}

/** Immutable identity of one active named-pool serving epoch. */
export interface AdaptivePoolServingRow {
  id: string;
  projectId: string;
  pool: Exclude<ModelPool, "all">;
  runId: string;
  deploymentId: string;
  activatedAt: number;
}

export interface AdaptiveObservationWrite {
  projectId: string;
  pool: "all" | "glm" | "openai" | "anthropic" | "mistral";
  requestId: string;
  runId: string;
  deploymentId: string;
  segmentKey: string;
  cohort: RouterAdaptiveCohort;
  policyVersion: string;
  modelAlias: string;
  taskClass: string;
  success: boolean;
  errorCode: string | null;
  durationMs: number;
  totalMicrousd: number;
  costComponentsText: string;
  createdAt: number;
}

export interface AdaptivePoolObservationWrite extends AdaptiveObservationWrite {
  pool: Exclude<ModelPool, "all">;
  /** The staged head and immutable serving epoch are both required by D1. */
  servingDeploymentId: string;
}

export interface AdaptiveOutcomeWrite {
  id: string;
  projectId: string;
  pool: ModelPool;
  requestId: string;
  runId: string;
  cohort: RouterAdaptiveCohort;
  signalType: string;
  reward: number;
  validatorVersion: string;
  idempotencyKey: string | null;
  createdAt: number;
}

export interface StoredAdaptiveOutcome {
  requestId: string;
  pool: ModelPool;
  runId: string;
  cohort: RouterAdaptiveCohort;
  signalType: string;
  reward: number;
  validatorVersion: string;
}

export type AdaptiveAuditAction =
  | "adaptive_config_updated"
  | "model_promotion_accepted"
  | "model_promotion_retired"
  | "adaptive_run_created"
  | "adaptive_run_materialized"
  | "adaptive_activated"
  | "adaptive_reverted";

export interface AdaptiveAuditWrite {
  id: string;
  projectId: string;
  actorKeyId: string | null;
  actorPseudonym: string;
  action: AdaptiveAuditAction;
  targetType: "adaptive_config" | "model_promotion" | "adaptive_run" | "adaptive_deployment";
  targetId: string;
  beforeHash: string | null;
  afterHash: string | null;
  reason: string;
  createdAt: number;
}

export interface AdaptiveAuditRow
  extends Pick<
    AdaptiveAuditWrite,
    "actorPseudonym" | "action" | "targetType" | "targetId" | "beforeHash" | "afterHash" | "reason" | "createdAt"
  > {
  id: string;
}

/** Bounded run trigger identity: opaque, idempotent Workflow instance ids. */
export const ADAPTIVE_RUN_ID_RE = /^arun-[A-Za-z0-9][A-Za-z0-9_.:-]{0,58}$/;

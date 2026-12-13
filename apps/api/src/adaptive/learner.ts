/**
 * Pure bounded learner over typed samples (Stage 5, ADR-0011 D5).
 *
 * Deterministic: no randomness, no clocks, no I/O, no content — same
 * inputs always produce the same estimates, splits, and routes. Train /
 * holdout split is a keyed HMAC over (project, server split key). Estimates use
 * conservative confidence bounds (Wilson intervals for rates, a 95% mean
 * lower bound for rewards); a route is confident only with the configured
 * sample floor and uncertainty ceiling.
 */
import { hmacMessage, hmacSha256Hex } from "../util/canonical";
import type { ModelPool } from "@ai-smart-router/shared";
import type { AdaptiveConfig } from "./types";

export const SPLIT_DOMAIN = "adaptive-split";
export const SPLIT_SCHEMA = "v1";
/** z for two-sided 95% confidence — deliberately conservative. */
export const Z_95 = 1.96;
/** Conservative holdout p95 latency regression bound for run gating. */
export const MAX_RUN_LATENCY_REGRESSION_PCT = 25;
/** Bounded materialization: at most this many segment rows per run. */
export const MAX_SEGMENTS_PER_RUN = 128;

export interface LearnerSample {
  /** Correlation id only; never used for assignment. */
  requestId: string;
  /** Exact or task-family segment key; null for baseline-arm samples. */
  segmentKey: string | null;
  /** Concrete served catalog alias. */
  alias: string;
  /** True when the sample served the literal static baseline arm. */
  isBaseline: boolean;
  success: boolean;
  durationMs: number;
  totalMicrousd: number;
  /** Normalized structured-outcome reward in [-1,1]; null when absent. */
  reward: number | null;
  split: "train" | "holdout";
}

/**
 * Deterministic train/holdout bucket: keyed hash of project + a persisted,
 * server-owned split key
 * mapped to basis points against the configured holdout allocation.
 * Adaptive observations keep the cohort assigned at serve time (immutable
 * holdout allocation); experiment observations are split by this same
 * function. Caller request/session ids are never inputs.
 */
export async function splitForHoldoutBps(
  derivationKey: string,
  projectId: string,
  serverSplitKey: string,
  holdoutBps: number,
  pool: ModelPool = "all",
): Promise<"train" | "holdout"> {
  // Preserve historical all-pool assignments byte-for-byte. Named pools
  // use a separate domain and include the pool in the HMAC tuple.
  const message = pool === "all"
    ? [SPLIT_DOMAIN, SPLIT_SCHEMA, projectId, serverSplitKey]
    : [SPLIT_DOMAIN, "v2", projectId, pool, serverSplitKey];
  const mac = await hmacSha256Hex(
    derivationKey,
    hmacMessage(message),
  );
  return Number.parseInt(mac.slice(0, 8), 16) % 10_000 < holdoutBps ? "holdout" : "train";
}

/** Wilson interval bounds for a binomial rate (z = 1.96). */
export function wilsonBounds(successes: number, n: number): { lcb: number; ucb: number } {
  if (n <= 0) return { lcb: 0, ucb: 0 };
  const p = successes / n;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const spread = (Z_95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { lcb: Math.max(0, center - spread), ucb: Math.min(1, center + spread) };
}

/** Nearest-rank p95 over a non-empty duration list (ascending input not required). */
export function nearestRankP95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const offset = Math.max(0, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[offset];
}

export interface SegmentAliasEstimate {
  alias: string;
  n: number;
  successes: number;
  errors: number;
  successRate: number;
  successWilsonLcb: number;
  errorRate: number;
  rewardMean: number | null;
  rewardLcb: number | null;
  uncertainty: number;
  p95LatencyMs: number | null;
  totalMicrousd: number;
  costPerSuccessMicrousd: number | null;
  confident: boolean;
}

/** Mean and 95% lower bound for rewards in [-1,1]; uncertainty in [0,1]. */
function rewardStats(rewards: readonly number[]): {
  mean: number;
  lcb: number;
  uncertainty: number;
} {
  const n = rewards.length;
  if (n === 0) return { mean: 0, lcb: -1, uncertainty: 1 };
  const mean = rewards.reduce((sum, value) => sum + value, 0) / n;
  if (n < 2) return { mean, lcb: -1, uncertainty: 1 };
  const variance = Math.max(
    0,
    rewards.reduce((sum, value) => sum + (value - mean) ** 2, 0) / n,
  );
  const sigma = Math.sqrt(variance);
  const uncertainty = Math.min(1, Math.max(0, (Z_95 * sigma) / Math.sqrt(n)));
  return { mean, lcb: Math.max(-1, mean - uncertainty), uncertainty };
}

function estimateFor(alias: string, samples: readonly LearnerSample[], config: AdaptiveConfig): SegmentAliasEstimate {
  const successes = samples.filter((sample) => sample.success).length;
  const errors = samples.length - successes;
  const wilson = wilsonBounds(successes, samples.length);
  const rewards = samples
    .map((sample) => sample.reward)
    .filter((value): value is number => value !== null);
  const reward = rewardStats(rewards);
  const durations = samples.map((sample) => sample.durationMs);
  const totalMicrousd = samples.reduce((sum, sample) => sum + sample.totalMicrousd, 0);
  // Conservative quality signal: the Wilson LCB of success, tightened by
  // reward uncertainty when rewards exist.
  const qualityUncertainty =
    rewards.length === samples.length
      ? Math.max(wilson.ucb - wilson.lcb, reward.uncertainty)
      : wilson.ucb - wilson.lcb;
  const uncertainty = Math.min(1, qualityUncertainty);
  return {
    alias,
    n: samples.length,
    successes,
    errors,
    successRate: samples.length === 0 ? 0 : successes / samples.length,
    successWilsonLcb: wilson.lcb,
    errorRate: samples.length === 0 ? 0 : errors / samples.length,
    rewardMean: rewards.length > 0 ? reward.mean : null,
    rewardLcb: rewards.length > 0 ? reward.lcb : null,
    uncertainty,
    p95LatencyMs: nearestRankP95(durations),
    totalMicrousd,
    costPerSuccessMicrousd:
      rewards.some((value) => value > 0)
        ? Math.round(totalMicrousd / rewards.filter((value) => value > 0).length)
        : null,
    confident:
      samples.length >= config.minTrainSamples &&
      rewards.length >= config.minTrainSamples &&
      uncertainty <= config.maxUncertainty,
  };
}

export type SegmentEstimates = Map<string, Map<string, SegmentAliasEstimate>>;

/**
 * Fit per-(segment, alias) conservative estimates over TRAIN samples.
 * Baseline-arm samples (isBaseline) never populate segment utilities —
 * they are the static comparison arm for gating, not learned candidates.
 */
export function fitSegmentUtilities(
  samples: readonly LearnerSample[],
  config: AdaptiveConfig,
): SegmentEstimates {
  const bySegment = new Map<string, Map<string, LearnerSample[]>>();
  for (const sample of samples) {
    if (sample.split !== "train" || sample.isBaseline || sample.segmentKey === null) continue;
    let byAlias = bySegment.get(sample.segmentKey);
    if (byAlias === undefined) {
      byAlias = new Map<string, LearnerSample[]>();
      bySegment.set(sample.segmentKey, byAlias);
    }
    const list = byAlias.get(sample.alias);
    if (list === undefined) byAlias.set(sample.alias, [sample]);
    else list.push(sample);
  }
  const out: SegmentEstimates = new Map();
  for (const [key, byAlias] of bySegment) {
    const estimates = new Map<string, SegmentAliasEstimate>();
    for (const [alias, list] of byAlias) {
      estimates.set(alias, estimateFor(alias, list, config));
    }
    out.set(key, estimates);
  }
  return out;
}

export interface SegmentRouteDraft {
  segmentKey: string;
  selectedAlias: string;
  explorationAlias: string | null;
  estimate: SegmentAliasEstimate;
  confident: boolean;
}

/** Deterministic candidate order: quality LCB desc, cost asc, p95 asc, alias asc. */
function orderCandidates(
  estimates: Iterable<SegmentAliasEstimate>,
): SegmentAliasEstimate[] {
  return [...estimates].sort((a, b) => {
    const qualityA = a.rewardLcb ?? a.successWilsonLcb;
    const qualityB = b.rewardLcb ?? b.successWilsonLcb;
    if (qualityA !== qualityB) return qualityB - qualityA;
    const costA = a.costPerSuccessMicrousd ?? Number.MAX_SAFE_INTEGER;
    const costB = b.costPerSuccessMicrousd ?? Number.MAX_SAFE_INTEGER;
    if (costA !== costB) return costA - costB;
    const latA = a.p95LatencyMs ?? Number.MAX_SAFE_INTEGER;
    const latB = b.p95LatencyMs ?? Number.MAX_SAFE_INTEGER;
    if (latA !== latB) return latA - latB;
    return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
  });
}

/**
 * Select the learned route for one segment: the best confident promoted,
 * policy-eligible candidate (never the baseline alias — a segment whose
 * best candidate is the baseline stays safe). The exploration alias is
 * the runner-up confident candidate. Unconfident / unseen / no-candidate
 * segments return null (caller serves the literal safe route).
 */
export function selectSegmentRoute(
  estimates: Map<string, SegmentAliasEstimate> | undefined,
  options: {
    promotedAliases: ReadonlySet<string>;
    eligibleAliases: ReadonlySet<string>;
    baselineAlias: string;
  },
): SegmentRouteDraft | null {
  if (estimates === undefined) return null;
  const candidates = orderCandidates(
    [...estimates.values()].filter(
      (estimate) =>
        estimate.confident &&
        estimate.alias !== options.baselineAlias &&
        options.promotedAliases.has(estimate.alias) &&
        options.eligibleAliases.has(estimate.alias),
    ),
  );
  if (candidates.length === 0) return null;
  const winner = candidates[0];
  const exploration =
    candidates.length > 1 && candidates[1] !== undefined ? candidates[1].alias : null;
  return {
    segmentKey: "",
    selectedAlias: winner.alias,
    explorationAlias: exploration !== null && exploration !== winner.alias ? exploration : null,
    estimate: winner,
    confident: true,
  };
}

/** Materializable segment drafts: confident routes only, bounded, deterministic. */
export function buildSegmentDrafts(
  fits: SegmentEstimates,
  options: {
    promotedAliases: ReadonlySet<string>;
    eligibleAliases: ReadonlySet<string>;
    baselineAlias: string;
  },
): SegmentRouteDraft[] {
  const drafts: SegmentRouteDraft[] = [];
  for (const [key, estimates] of fits) {
    const draft = selectSegmentRoute(estimates, options);
    if (draft !== null) drafts.push({ ...draft, segmentKey: key });
  }
  // Bounded, deterministic order: strongest sample evidence first.
  drafts.sort((a, b) => {
    if (a.estimate.n !== b.estimate.n) return b.estimate.n - a.estimate.n;
    return a.segmentKey < b.segmentKey ? -1 : a.segmentKey > b.segmentKey ? 1 : 0;
  });
  return drafts.slice(0, MAX_SEGMENTS_PER_RUN);
}

export interface HoldoutArmStats {
  n: number;
  labeledN: number;
  successes: number;
  successRate: number;
  successWilsonLcb: number;
  successWilsonUcb: number;
  errorRate: number;
  p95LatencyMs: number | null;
  rewardMean: number | null;
  rewardLcb: number | null;
  totalMicrousd: number;
  costPerSuccessMicrousd: number | null;
}

export interface HoldoutEvaluation {
  staticArm: HoldoutArmStats | null;
  learnedArm: HoldoutArmStats | null;
  pass: boolean;
  rejectionCode:
    | null
    | "insufficient_holdout"
    | "insufficient_quality_evidence"
    | "quality_noninferiority"
    | "error_regression"
    | "latency_regression"
    | "cost_gate";
  costReductionBps: number | null;
}

function armStats(samples: readonly LearnerSample[]): HoldoutArmStats | null {
  if (samples.length === 0) return null;
  const successes = samples.filter((sample) => sample.success).length;
  const wilson = wilsonBounds(successes, samples.length);
  const rewards = samples
    .map((sample) => sample.reward)
    .filter((value): value is number => value !== null);
  const totalMicrousd = samples.reduce((sum, sample) => sum + sample.totalMicrousd, 0);
  return {
    n: samples.length,
    labeledN: rewards.length,
    successes,
    successRate: successes / samples.length,
    successWilsonLcb: wilson.lcb,
    successWilsonUcb: wilson.ucb,
    errorRate: (samples.length - successes) / samples.length,
    p95LatencyMs: nearestRankP95(samples.map((sample) => sample.durationMs)),
    rewardMean: rewards.length > 0 ? rewards.reduce((sum, value) => sum + value, 0) / rewards.length : null,
    rewardLcb: rewards.length > 0 ? rewardStats(rewards).lcb : null,
    totalMicrousd,
    costPerSuccessMicrousd:
      rewards.some((value) => value > 0)
        ? Math.round(totalMicrousd / rewards.filter((value) => value > 0).length)
        : null,
  };
}

/**
 * Holdout gate (ADR-0011 D5): quality non-inferiority, error delta, p95
 * latency bound, and the configured >= 20% cost-per-successful-outcome
 * reduction. Missing evidence rejects; nothing auto-passes.
 */
export function evaluateHoldoutGate(
  holdoutSamples: readonly LearnerSample[],
  config: AdaptiveConfig,
): HoldoutEvaluation {
  const staticSamples = holdoutSamples.filter((sample) => sample.isBaseline);
  const learnedSamples = holdoutSamples.filter((sample) => !sample.isBaseline);
  const staticArm = armStats(staticSamples);
  const learnedArm = armStats(learnedSamples);

  if (
    staticArm === null ||
    learnedArm === null ||
    staticArm.n < config.minHoldoutSamples ||
    learnedArm.n < config.minHoldoutSamples
  ) {
    return {
      staticArm,
      learnedArm,
      pass: false,
      rejectionCode: "insufficient_holdout",
      costReductionBps: null,
    };
  }

  // HTTP success measures availability only. Promotion needs labeled task
  // outcomes in both arms before it may claim quality or cost per success.
  if (staticArm.labeledN < config.minHoldoutSamples ||
      learnedArm.labeledN < config.minHoldoutSamples ||
      staticArm.rewardMean === null || learnedArm.rewardLcb === null) {
    return { staticArm, learnedArm, pass: false,
      rejectionCode: "insufficient_quality_evidence", costReductionBps: null };
  }

  // Quality non-inferiority: the learned arm's conservative LCB must not
  // fall below the static arm's point estimate minus the margin.
  if (learnedArm.successWilsonLcb < staticArm.successRate - config.qualityMargin) {
    return { staticArm, learnedArm, pass: false, rejectionCode: "quality_noninferiority", costReductionBps: null };
  }
  if (learnedArm.rewardLcb < staticArm.rewardMean - config.qualityMargin) {
    return { staticArm, learnedArm, pass: false, rejectionCode: "quality_noninferiority", costReductionBps: null };
  }
  if (learnedArm.errorRate > staticArm.errorRate + config.driftMaxErrorDelta) {
    return { staticArm, learnedArm, pass: false, rejectionCode: "error_regression", costReductionBps: null };
  }
  if (
    staticArm.p95LatencyMs !== null &&
    learnedArm.p95LatencyMs !== null &&
    learnedArm.p95LatencyMs >
      staticArm.p95LatencyMs * (1 + MAX_RUN_LATENCY_REGRESSION_PCT / 100)
  ) {
    return { staticArm, learnedArm, pass: false, rejectionCode: "latency_regression", costReductionBps: null };
  }
  if (
    staticArm.costPerSuccessMicrousd === null ||
    learnedArm.costPerSuccessMicrousd === null ||
    staticArm.costPerSuccessMicrousd <= 0
  ) {
    return { staticArm, learnedArm, pass: false, rejectionCode: "cost_gate", costReductionBps: null };
  }
  const costReductionBps = Math.floor(
    ((staticArm.costPerSuccessMicrousd - learnedArm.costPerSuccessMicrousd) /
      staticArm.costPerSuccessMicrousd) *
      10_000,
  );
  if (costReductionBps < config.requiredCostReductionBps) {
    return { staticArm, learnedArm, pass: false, rejectionCode: "cost_gate", costReductionBps };
  }
  return { staticArm, learnedArm, pass: true, rejectionCode: null, costReductionBps };
}

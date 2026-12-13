/**
 * Deterministic routing engine (Stage 2, ADR-0008 D3/D4).
 *
 * Two pure stages over (catalog, policy, allowlist, features):
 *   1. hard eligibility filters — capability, context/output limits, risk
 *      ceiling, policy exclusions, allowlist;
 *   2. mode scoring with fixed, deterministic tie-breaks.
 *
 * The output is an ordered, alias-unique candidate plan: primary first,
 * then fallbacks. No I/O, no clocks, no randomness — identical inputs
 * produce an identical plan, which is what the property tests assert.
 */
import type { CatalogEntry, ModelCatalog } from "../catalog/catalog";
import { catalogCostUsd } from "../catalog/catalog";
import { RouterError } from "../errors";
import {
  qualityFor,
  RISK_RANK,
  type Mode,
  type PolicyDocument,
} from "./policy";
import { complexityBand, type RequestFeatures } from "./features";

export interface Candidate {
  alias: string;
  entry: CatalogEntry;
  /** Provisional policy quality for the request's task class. */
  quality: number;
  /** Expected per-request cost (USD) from provisional catalog pricing. */
  expectedCostUsd: number;
  /** Provisional expected latency in ms. */
  latencyMs: number;
  /** Provisional reliability estimate in [0,1]. */
  reliability: number;
}

export interface EngineInput {
  catalog: ModelCatalog;
  policy: PolicyDocument;
  allowlist: ReadonlySet<string>;
  features: RequestFeatures;
}

export interface EngineResult {
  /** Ordered candidates: primary first. Length ≥ 1 on success. */
  plan: Candidate[];
  /** Prose-free machine reason for the primary choice. */
  reason: "mode_scored" | "no_eligible_static_baseline";
}

/** Normalize a latency estimate for the Balance utility term. */
function latencyTerm(latencyMs: number): number {
  return Math.min(1, latencyMs / 10_000);
}

function billedInputTokens(entry: CatalogEntry, features: RequestFeatures): number {
  return features.approxContextTokens + (entry.cost.inputTokenOverhead ?? 0);
}

function expectedCostUsd(entry: CatalogEntry, features: RequestFeatures): number {
  return catalogCostUsd(entry, billedInputTokens(entry, features), features.approxOutputTokens);
}

/**
 * Hard filters (ADR-0008 D3). A candidate must satisfy ALL of them before
 * any scoring happens. Order is fixed; each filter is total over its
 * inputs.
 */
export function eligibleCandidates(input: EngineInput): Candidate[] {
  const { catalog, policy, allowlist, features } = input;
  const candidates: Candidate[] = [];

  for (const entry of catalog.enabledEntries()) {
    if (!allowlist.has(entry.alias)) continue;
    if (entry.capabilities.chat !== true) continue;
    if (policy.excludedAliases.includes(entry.alias)) continue;

    if (features.tools && entry.capabilities.tools !== true) continue;
    if (features.structuredOutput && entry.capabilities.structuredOutputs !== true) continue;

    const inputTokens = billedInputTokens(entry, features);
    if (inputTokens > entry.capabilities.contextWindow) continue;
    if (features.approxOutputTokens > entry.capabilities.maxOutputTokens) continue;
    if (
      inputTokens + features.approxOutputTokens >
      entry.capabilities.contextWindow
    ) continue;

    const ceiling = policy.riskCeiling[entry.alias];
    if (ceiling === undefined) continue;
    if (RISK_RANK[ceiling] < RISK_RANK[features.riskClass]) continue;

    const quality = qualityFor(features.taskClass, entry.alias, policy);
    const latencyMs = policy.latencyMs[entry.alias];
    const reliability = policy.reliability[entry.alias];
    if (quality === null || latencyMs === undefined || reliability === undefined) continue;
    // A caller-supplied floor is a hard constraint in every mode, including
    // intelligence and session-affinity reuse. Project mode floors retain
    // their existing best-effort strongest fallback semantics.
    if (features.qualityFloor !== null && quality < features.qualityFloor) continue;
    if (features.deadlineExplicit && latencyMs > features.deadlineMs) continue;

    const costUsd = expectedCostUsd(entry, features);
    if (
      features.maxCostMicrousd !== null &&
      Math.ceil(costUsd * 1_000_000) > features.maxCostMicrousd
    ) continue;

    candidates.push({
      alias: entry.alias,
      entry,
      quality,
      expectedCostUsd: costUsd,
      latencyMs,
      reliability,
    });
  }

  // Deterministic base order: alias ascending.
  candidates.sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));
  return candidates;
}

/** Cost-mode comparison: cheapest acceptable, then quality, latency, alias. */
function compareCost(a: Candidate, b: Candidate): number {
  if (a.expectedCostUsd !== b.expectedCostUsd) return a.expectedCostUsd - b.expectedCostUsd;
  if (a.quality !== b.quality) return b.quality - a.quality;
  if (a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
  return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
}

/** Intelligence: max quality, then latency, cost, alias. */
function compareIntelligence(a: Candidate, b: Candidate): number {
  if (a.quality !== b.quality) return b.quality - a.quality;
  if (a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
  if (a.expectedCostUsd !== b.expectedCostUsd) return a.expectedCostUsd - b.expectedCostUsd;
  return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
}

/**
 * Balance: maximize wq·Q − wc·Ĉ − wl·L̂ − wr·R̂ where Ĉ is cost normalized
 * by the most expensive eligible candidate and L̂ caps latency at 1.
 * Ties: quality desc, cost asc, latency asc, alias asc (TRD §7).
 */
function balanceUtility(
  candidate: Candidate,
  maxCostUsd: number,
  weights: PolicyDocument["modeWeights"],
): number {
  const costTerm = maxCostUsd > 0 ? candidate.expectedCostUsd / maxCostUsd : 0;
  return (
    weights.wq * candidate.quality -
    weights.wc * costTerm -
    weights.wl * latencyTerm(candidate.latencyMs) -
    weights.wr * (1 - candidate.reliability)
  );
}

function compareBalance(
  maxCostUsd: number,
  weights: PolicyDocument["modeWeights"],
): (a: Candidate, b: Candidate) => number {
  return (a, b) => {
    const ua = balanceUtility(a, maxCostUsd, weights);
    const ub = balanceUtility(b, maxCostUsd, weights);
    if (ua !== ub) return ub - ua;
    if (a.quality !== b.quality) return b.quality - a.quality;
    if (a.expectedCostUsd !== b.expectedCostUsd) return a.expectedCostUsd - b.expectedCostUsd;
    if (a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
    return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
  };
}

/**
 * Build the ordered candidate plan for a mode. Throws
 * `router_policy_denied` when nothing (including the static baseline)
 * is eligible — fail closed (TRD §7 safe defaults).
 */
export function planForMode(input: EngineInput, mode: Mode): EngineResult {
  const candidates = eligibleCandidates(input);
  if (candidates.length === 0) {
    throw new RouterError(
      "router_policy_denied",
      "no eligible route satisfies the request constraints",
    );
  }

  const { policy, features } = input;
  let ordered: Candidate[];

  if (mode === "intelligence") {
    ordered = [...candidates].sort(compareIntelligence);
  } else if (mode === "cost") {
    const floor = Math.max(policy.qualityFloors[features.taskClass], features.qualityFloor ?? 0);
    const acceptable = candidates.filter((candidate) => candidate.quality >= floor);
    if (acceptable.length === 0) {
      // No candidate meets the quality floor: choose the STRONGEST
      // candidate, never the cheapest (PRD §7 Cost mode).
      ordered = [...candidates].sort(compareIntelligence);
    } else {
      ordered = acceptable.sort(compareCost);
    }
  } else if (complexityBand(features.complexityScore) === "efficient") {
    const floor = Math.max(policy.qualityFloors[features.taskClass], features.qualityFloor ?? 0);
    const acceptable = candidates.filter((candidate) => candidate.quality >= floor);
    ordered = (acceptable.length > 0 ? acceptable : [...candidates]).sort(
      acceptable.length > 0 ? compareCost : compareIntelligence,
    );
  } else if (complexityBand(features.complexityScore) === "frontier") {
    ordered = [...candidates].sort(compareIntelligence);
  } else {
    const maxCostUsd = Math.max(...candidates.map((candidate) => candidate.expectedCostUsd));
    ordered = [...candidates].sort(compareBalance(maxCostUsd, policy.modeWeights));
  }

  return { plan: ordered, reason: "mode_scored" };
}

/**
 * Fallback plan: the ordered candidate list truncated to the policy's
 * attempt cap. Alias-unique by construction (catalog aliases are unique).
 */
export function fallbackPlan(
  plan: readonly Candidate[],
  maxAttempts: number,
  maxTotalMicrousd: number | null = null,
): Candidate[] {
  const cap = Math.max(1, Math.min(3, Math.round(maxAttempts)));
  if (maxTotalMicrousd === null) return plan.slice(0, cap);
  const bounded: Candidate[] = [];
  let total = 0;
  for (const candidate of plan.slice(0, cap)) {
    const next = Math.ceil(candidate.expectedCostUsd * 1_000_000);
    if (total + next > maxTotalMicrousd) break;
    bounded.push(candidate);
    total += next;
  }
  return bounded;
}

/**
 * Validate a stored/affinity alias against the CURRENT hard filters:
 * affinity and policy snapshots may only reuse a route that would still
 * be chosen-eligible today (ADR-0008 D6).
 */
export function candidateForAlias(input: EngineInput, alias: string): Candidate | null {
  const match = eligibleCandidates(input).find((candidate) => candidate.alias === alias);
  return match ?? null;
}

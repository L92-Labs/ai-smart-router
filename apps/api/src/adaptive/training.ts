/**
 * Stage-5 adaptive training pipeline (ADR-0011 D8).
 *
 * Each phase is deterministic given the claim snapshot: the evidence
 * window is pinned to the run's claim time, so replaying a Workflow step
 * after a restart reloads identical evidence. The pipeline NEVER
 * activates, publishes, or replaces traffic — it only materializes an
 * immutable `eligible|rejected` run plus its segment routes and audit row.
 */
import { canonicalJson, sha256Hex } from "../util/canonical";
import { staticCatalog, BASELINE_ALIAS } from "../catalog/catalog";
import { MODEL_POOLS, type ModelPool } from "@ai-smart-router/shared";
import { validatePolicyDocument } from "../routing/policy";
import type { AdaptiveConfig, AdaptiveRunSource } from "./types";
import {
  ADAPTIVE_CONFIG_SCHEMA,
  ADAPTIVE_SAFE_SELECTOR,
  DISABLED_ADAPTIVE_CONFIG,
  parseAdaptiveConfigUpdate,
} from "./types";
import {
  ADAPTIVE_EVIDENCE_MAX_SAMPLES,
  type AdaptiveStoreInterface,
} from "./store";
import {
  buildSegmentDrafts,
  evaluateHoldoutGate,
  fitSegmentUtilities,
  type HoldoutEvaluation,
  type LearnerSample,
  type SegmentRouteDraft,
} from "./learner";
import { serializeCostLedger, buildCostLedger, ledgerTotalMicrousd } from "./cost";

export const DAY_MS = 86_400_000;

export interface AdaptiveRunInput {
  store: AdaptiveStoreInterface;
  derivationKey: string;
  projectId: string;
  runId: string;
  source: AdaptiveRunSource;
  pool?: ModelPool;
  nowMs: number;
}

export interface ClaimResult {
  status: "claimed" | "already_claimed" | "disabled" | "no_policy" | "no_promotions";
  pool: ModelPool;
  config: AdaptiveConfig | null;
  configHash: string | null;
  policyVersion: string | null;
  policyHash: string | null;
  policyDocumentText: string | null;
  promotedAliases: string[];
  allowlist: string[];
  windowStart: number;
  windowEnd: number;
  runState: "running" | "eligible" | "rejected" | "failed" | null;
  storedDecision: "eligible" | "rejected" | null;
}

interface RunTrainingSnapshot {
  schema: 1;
  pool?: Exclude<ModelPool, "all">;
  config: AdaptiveConfig;
  promotedAliases: string[];
  allowlist: string[];
  policyDocumentText: string;
}

function parseRunTrainingSnapshot(text: string): RunTrainingSnapshot | null {
  const parsed = safeParse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (value.schema !== ADAPTIVE_CONFIG_SCHEMA) return null;
  if (value.pool !== undefined && value.pool !== "glm" && value.pool !== "openai" && value.pool !== "anthropic") return null;
  if (!Array.isArray(value.promotedAliases) || !Array.isArray(value.allowlist)) return null;
  if (typeof value.policyDocumentText !== "string") return null;
  const aliases = value.promotedAliases;
  const allowlist = value.allowlist;
  if (
    aliases.length > 100 || allowlist.length > 100 ||
    aliases.some((alias) => typeof alias !== "string" || alias.length < 1 || alias.length > 128) ||
    allowlist.some((alias) => typeof alias !== "string" || alias.length < 1 || alias.length > 128)
  ) {
    return null;
  }
  const rawConfig = value.config;
  if (typeof rawConfig !== "object" || rawConfig === null || Array.isArray(rawConfig)) return null;
  const { schema: _schema, safeSelector: _safeSelector, ...configFields } = rawConfig as Record<string, unknown>;
  const normalized = parseAdaptiveConfigUpdate(configFields);
  if (
    normalized === null ||
    _schema !== ADAPTIVE_CONFIG_SCHEMA ||
    _safeSelector !== ADAPTIVE_SAFE_SELECTOR ||
    validatePolicyDocument(safeParse(value.policyDocumentText)) === null
  ) {
    return null;
  }
  return {
    schema: ADAPTIVE_CONFIG_SCHEMA,
    ...(value.pool === undefined ? {} : { pool: value.pool }),
    config: {
      schema: ADAPTIVE_CONFIG_SCHEMA,
      safeSelector: ADAPTIVE_SAFE_SELECTOR,
      ...normalized,
    },
    promotedAliases: [...new Set(aliases as string[])].sort(),
    allowlist: [...new Set(allowlist as string[])].sort(),
    policyDocumentText: value.policyDocumentText,
  };
}

function emptyClaim(
  status: ClaimResult["status"],
  config: AdaptiveConfig | null,
  pool: ModelPool,
): ClaimResult {
  return {
    status,
    pool,
    config,
    configHash: null,
    policyVersion: null,
    policyHash: null,
    policyDocumentText: null,
    promotedAliases: [],
    allowlist: [],
    windowStart: 0,
    windowEnd: 0,
    runState: null,
    storedDecision: null,
  };
}

export interface EvidenceSummary {
  adaptiveCount: number;
  experimentCount: number;
  trainCount: number;
  holdoutCount: number;
  staticHoldoutN: number;
  learnedHoldoutN: number;
}

export interface FitSummary {
  segmentCount: number;
  confidentSegments: number;
  topSegments: string[];
}

export interface GateSummary {
  decision: "eligible" | "rejected";
  rejectionCode: string | null;
  costReductionBps: number | null;
  staticQualityLcb: number | null;
  learnedQualityLcb: number | null;
  staticErrorRate: number | null;
  learnedErrorRate: number | null;
  staticP95LatencyMs: number | null;
  learnedP95LatencyMs: number | null;
  staticCostPerSuccessMicrousd: number | null;
  learnedCostPerSuccessMicrousd: number | null;
  staticRewardMean: number | null;
  learnedRewardMean: number | null;
}

/** Step 1: snapshot config/policy/promotions and idempotently claim the run. */
export async function claimAdaptiveRun(input: AdaptiveRunInput): Promise<ClaimResult> {
  const { store, projectId, runId, source, nowMs } = input;
  const pool = input.pool ?? "all";
  const existing = await store.findRun(projectId, runId);
  if (existing !== null) {
    // A replay must never read evidence from a different pool than the
    // persisted run, even if the workflow parameters have changed.
    if (existing.pool !== pool) return emptyClaim("disabled", null, pool);
    const snapshot = parseRunTrainingSnapshot(existing.configSnapshotText);
    if (snapshot === null || (snapshot.pool ?? "all") !== pool) return emptyClaim("no_policy", null, pool);
    return {
      status: "already_claimed",
      pool,
      config: snapshot.config,
      configHash: existing.configHash,
      policyVersion: existing.sourcePolicyVersion,
      policyHash: existing.sourcePolicyHash,
      policyDocumentText: snapshot.policyDocumentText,
      promotedAliases: snapshot.promotedAliases,
      allowlist: snapshot.allowlist,
      windowStart: existing.trainWindowStart,
      windowEnd: existing.trainWindowEnd,
      runState: existing.state,
      storedDecision: existing.decision,
    };
  }
  const { config } = await store.getConfig(projectId);
  const policy = await store.acceptedPolicyHead(projectId);
  if (!config.enabled) {
    return emptyClaim("disabled", config, pool);
  }
  if (policy === null) {
    return emptyClaim("no_policy", config, pool);
  }
  const promotions = pool === "all"
    ? await store.listPromotions(projectId, 100, 0)
    : await store.listPoolPromotions(projectId, pool, 100, 0);
  const poolAliases = pool === "all" ? null : new Set<string>(MODEL_POOLS[pool].aliases);
  const promotedAliases = promotions
    .filter((p) => p.state === "accepted" && (poolAliases === null || poolAliases.has(p.alias)))
    .map((p) => p.alias);
  if (promotedAliases.length === 0) {
    return { ...emptyClaim("no_promotions", config, pool), policyVersion: policy.version, policyHash: policy.docHash };
  }
  const allowlist = [...await store.projectAllowlist(projectId)]
    .filter((alias) => poolAliases === null || poolAliases.has(alias))
    .sort();
  const snapshot: RunTrainingSnapshot = {
    schema: ADAPTIVE_CONFIG_SCHEMA,
    ...(pool === "all" ? {} : { pool }),
    config,
    promotedAliases: [...new Set(promotedAliases)].sort(),
    allowlist: [...new Set(allowlist)].sort(),
    policyDocumentText: policy.documentText,
  };
  const snapshotText = canonicalJson(snapshot);
  const configHash = await sha256Hex(snapshotText);
  const windowStart = nowMs - config.retentionDays * DAY_MS;
  const claimed = await store.claimRun(
    {
      id: runId,
      projectId,
      pool,
      source,
      sourcePolicyVersion: policy.version,
      sourcePolicyHash: policy.docHash,
      configSnapshotText: snapshotText,
      configHash,
      trainWindowStart: windowStart,
      trainWindowEnd: nowMs,
      holdoutWindowStart: windowStart,
      holdoutWindowEnd: nowMs,
      createdAt: nowMs,
    },
    {
      id: `aaudit-${runId}-created`,
      projectId,
      actorKeyId: null,
      actorPseudonym: `adaptive:${source}`,
      action: "adaptive_run_created",
      targetType: "adaptive_run",
      targetId: runId,
      beforeHash: null,
      afterHash: configHash,
      reason: `adaptive run claimed (${source})`,
      createdAt: nowMs,
    },
  );
  if (!claimed) {
    const raced = await store.findRun(projectId, runId);
    if (raced !== null) return claimAdaptiveRun(input);
    return emptyClaim("no_policy", config, pool);
  }
  return {
    status: "claimed",
    pool,
    config,
    configHash,
    policyVersion: policy.version,
    policyHash: policy.docHash,
    policyDocumentText: policy.documentText,
    promotedAliases: snapshot.promotedAliases,
    allowlist: snapshot.allowlist,
    windowStart,
    windowEnd: nowMs,
    runState: "running",
    storedDecision: null,
  };
}

/**
 * Load the deterministic evidence set for a claimed run. `evidenceNowMs`
 * is pinned to the claim time so every phase reloads the same pages.
 */
export async function loadEvidenceForRun(
  input: AdaptiveRunInput,
  claim: ClaimResult,
): Promise<{ samples: LearnerSample[]; summary: EvidenceSummary }> {
  const { store, derivationKey, projectId } = input;
  if (claim.config === null || claim.configHash === null) {
    return {
      samples: [],
      summary: {
        adaptiveCount: 0,
        experimentCount: 0,
        trainCount: 0,
        holdoutCount: 0,
        staticHoldoutN: 0,
        learnedHoldoutN: 0,
      },
    };
  }
  const adaptive = await store.loadAdaptiveEvidence(
    derivationKey,
    projectId,
    claim.config.holdoutBps,
    claim.windowStart,
    claim.windowEnd,
    claim.pool,
  );
  const experiment = await store.loadExperimentEvidence(
    derivationKey,
    projectId,
    claim.config.holdoutBps,
    claim.windowEnd,
    Math.max(0, ADAPTIVE_EVIDENCE_MAX_SAMPLES - adaptive.length),
    claim.pool,
  );
  const poolAliases = claim.pool === "all" ? null : new Set<string>(MODEL_POOLS[claim.pool].aliases);
  const samples = [...adaptive, ...experiment]
    .filter((sample) => poolAliases === null || poolAliases.has(sample.alias));
  const holdout = samples.filter((sample) => sample.split === "holdout");
  return {
    samples,
    summary: {
      adaptiveCount: adaptive.length,
      experimentCount: experiment.length,
      trainCount: samples.length - holdout.length,
      holdoutCount: holdout.length,
      staticHoldoutN: holdout.filter((sample) => sample.isBaseline).length,
      learnedHoldoutN: holdout.filter((sample) => !sample.isBaseline).length,
    },
  };
}

/**
 * Aliases the snapshot accepted policy currently knows and permits
 * (quality/latency/reliability/risk numbers present, not excluded), also
 * required to sit in the project allowlist and catalog.
 */
export function policyEligibleAliases(
  documentText: string,
  allowlist: readonly string[],
): Set<string> {
  const eligible = new Set<string>();
  const parsed = validatePolicyDocument(safeParse(documentText));
  if (parsed === null) return eligible;
  const allowed = new Set(allowlist);
  for (const entry of staticCatalog.enabledEntries()) {
    if (!allowed.has(entry.alias)) continue;
    if (parsed.excludedAliases.includes(entry.alias)) continue;
    if (parsed.latencyMs[entry.alias] === undefined) continue;
    if (parsed.reliability[entry.alias] === undefined) continue;
    if (parsed.riskCeiling[entry.alias] === undefined) continue;
    eligible.add(entry.alias);
  }
  return eligible;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Step 3: fit conservative segment utilities and build bounded drafts. */
export function fitEvidence(
  samples: readonly LearnerSample[],
  claim: ClaimResult,
  eligibleAliases: ReadonlySet<string>,
): { drafts: SegmentRouteDraft[]; summary: FitSummary } {
  if (claim.config === null) {
    return { drafts: [], summary: { segmentCount: 0, confidentSegments: 0, topSegments: [] } };
  }
  const fits = fitSegmentUtilities(samples, claim.config);
  const drafts = buildSegmentDrafts(fits, {
    promotedAliases: new Set(claim.promotedAliases),
    eligibleAliases,
    baselineAlias: claim.pool === "all" ? BASELINE_ALIAS : MODEL_POOLS[claim.pool].baseline,
  });
  return {
    drafts,
    summary: {
      segmentCount: fits.size,
      confidentSegments: drafts.length,
      topSegments: drafts.slice(0, 5).map((draft) => draft.segmentKey),
    },
  };
}

/** Step 4: evaluate the holdout gate (quality/errors/latency/total cost). */
export function evaluateEvidence(
  samples: readonly LearnerSample[],
  claim: ClaimResult,
): { gate: HoldoutEvaluation } {
  if (claim.config === null) {
    return { gate: { staticArm: null, learnedArm: null, pass: false, rejectionCode: "insufficient_holdout", costReductionBps: null } };
  }
  const holdout = samples.filter((sample) => sample.split === "holdout");
  const promoted = new Set(claim.promotedAliases);
  const gated = holdout.filter(
    (sample) => sample.isBaseline
      ? claim.pool === "all" || sample.alias === MODEL_POOLS[claim.pool].baseline
      : promoted.has(sample.alias),
  );
  return { gate: evaluateHoldoutGate(gated, claim.config) };
}

/** Step 5: combine gate + drafts into the final run decision. */
export function gateEvidence(
  gate: HoldoutEvaluation,
  drafts: readonly SegmentRouteDraft[],
  summary: EvidenceSummary,
): GateSummary {
  const base: GateSummary = {
    decision: "rejected",
    rejectionCode: gate.rejectionCode ?? "insufficient_evidence",
    costReductionBps: gate.costReductionBps,
    staticQualityLcb: gate.staticArm?.successWilsonLcb ?? null,
    learnedQualityLcb: gate.learnedArm?.successWilsonLcb ?? null,
    staticErrorRate: gate.staticArm?.errorRate ?? null,
    learnedErrorRate: gate.learnedArm?.errorRate ?? null,
    staticP95LatencyMs: gate.staticArm?.p95LatencyMs ?? null,
    learnedP95LatencyMs: gate.learnedArm?.p95LatencyMs ?? null,
    staticCostPerSuccessMicrousd: gate.staticArm?.costPerSuccessMicrousd ?? null,
    learnedCostPerSuccessMicrousd: gate.learnedArm?.costPerSuccessMicrousd ?? null,
    staticRewardMean: gate.staticArm?.rewardMean ?? null,
    learnedRewardMean: gate.learnedArm?.rewardMean ?? null,
  };
  if (!gate.pass) return base;
  if (summary.trainCount + summary.holdoutCount === 0) {
    return { ...base, rejectionCode: "insufficient_evidence" };
  }
  if (drafts.length === 0) {
    return { ...base, rejectionCode: "no_promoted_candidates" };
  }
  return { ...base, decision: "eligible", rejectionCode: null };
}

/**
 * Step 6: materialize the immutable run + segment routes (idempotent;
 * a second call no-ops because the run is no longer `running`).
 */
export async function materializeAdaptiveRun(
  input: AdaptiveRunInput,
  claim: ClaimResult,
  samples: readonly LearnerSample[],
  drafts: readonly SegmentRouteDraft[],
  gateSummary: GateSummary,
  summary: EvidenceSummary,
): Promise<{ materialized: boolean; decision: "eligible" | "rejected" }> {
  const { store, projectId, runId, nowMs } = input;
  const draftRows = drafts.map((draft) => ({
    segmentKey: draft.segmentKey,
    selectedAlias: draft.selectedAlias,
    safeAlias: ADAPTIVE_SAFE_SELECTOR,
    explorationAlias: draft.explorationAlias,
    samplesTrain: draft.estimate.n,
    rewardMean: draft.estimate.rewardMean,
    rewardLcb: draft.estimate.rewardLcb,
    uncertainty: draft.estimate.uncertainty,
    successRate: draft.estimate.successRate,
    errorRate: draft.estimate.errorRate,
    p95LatencyMs: draft.estimate.p95LatencyMs,
    costPerSuccessMicrousd: draft.estimate.costPerSuccessMicrousd,
    totalCostMicrousd: draft.estimate.totalMicrousd,
    confident: draft.confident,
  }));
  const ledger = buildCostLedger({
    // Evidence-processing cost is CPU-only; the ledger records the
    // component structure with a measured total of zero billable spend.
    primaryMicrousd: 0,
  });
  const draftHash = await sha256Hex(canonicalJson(draftRows));
  const materialized = await store.materializeRun(
    runId,
    {
      trainCount: summary.trainCount,
      holdoutCount: summary.holdoutCount,
      staticHoldoutN: summary.staticHoldoutN,
      learnedHoldoutN: summary.learnedHoldoutN,
      staticQualityLcb: gateSummary.staticQualityLcb,
      learnedQualityLcb: gateSummary.learnedQualityLcb,
      staticRewardMean: gateSummary.staticRewardMean,
      learnedRewardMean: gateSummary.learnedRewardMean,
      staticErrorRate: gateSummary.staticErrorRate,
      learnedErrorRate: gateSummary.learnedErrorRate,
      staticP95LatencyMs: gateSummary.staticP95LatencyMs,
      learnedP95LatencyMs: gateSummary.learnedP95LatencyMs,
      staticCostPerSuccessMicrousd: gateSummary.staticCostPerSuccessMicrousd,
      learnedCostPerSuccessMicrousd: gateSummary.learnedCostPerSuccessMicrousd,
      costReductionBps: gateSummary.costReductionBps,
      costComponentsText: serializeCostLedger(ledger),
      segmentCount: draftRows.length,
      decision: gateSummary.decision,
      rejectionCode: gateSummary.rejectionCode,
      draftHash,
    },
    draftRows,
    {
      id: `aaudit-${runId}-materialized`,
      projectId,
      actorKeyId: null,
      actorPseudonym: `adaptive:${input.source}`,
      action: "adaptive_run_materialized",
      targetType: "adaptive_run",
      targetId: runId,
      beforeHash: claim.configHash,
      afterHash: draftHash,
      reason: `adaptive run ${gateSummary.decision}${
        gateSummary.rejectionCode === null ? "" : ` (${gateSummary.rejectionCode})`
      }`,
      createdAt: nowMs,
    },
    nowMs,
  );
  if (!materialized && (samples.length > 0 || drafts.length > 0)) {
    // Idempotent skip: the run was already terminal (Workflow retry).
  }
  return { materialized, decision: gateSummary.decision };
}

/**
 * Single-shot executor (used by tests and any non-Workflow caller): runs
 * the full deterministic pipeline against the store without durable step
 * boundaries. The Workflow wraps the same phases in `step.do`.
 */
export async function executeAdaptiveRun(input: AdaptiveRunInput): Promise<
  GateSummary & { claimStatus: ClaimResult["status"]; segmentCount: number; costComponentsTotal: number }
> {
  const claim = await claimAdaptiveRun(input);
  if (claim.status !== "claimed" && claim.status !== "already_claimed") {
    return {
      decision: "rejected",
      rejectionCode:
        claim.status === "disabled"
          ? "disabled"
          : claim.status === "no_promotions"
            ? "no_promoted_candidates"
            : "insufficient_evidence",
      costReductionBps: null,
      staticQualityLcb: null,
      learnedQualityLcb: null,
      staticErrorRate: null,
      learnedErrorRate: null,
      staticP95LatencyMs: null,
      learnedP95LatencyMs: null,
      staticCostPerSuccessMicrousd: null,
      learnedCostPerSuccessMicrousd: null,
      staticRewardMean: null,
      learnedRewardMean: null,
      claimStatus: claim.status,
      segmentCount: 0,
      costComponentsTotal: 0,
    };
  }
  if (
    claim.status === "already_claimed" &&
    claim.runState !== null &&
    claim.runState !== "running" &&
    claim.storedDecision !== null
  ) {
    return {
      decision: claim.storedDecision,
      rejectionCode: claim.storedDecision === "eligible" ? null : "already_claimed",
      costReductionBps: null,
      staticQualityLcb: null,
      learnedQualityLcb: null,
      staticErrorRate: null,
      learnedErrorRate: null,
      staticP95LatencyMs: null,
      learnedP95LatencyMs: null,
      staticCostPerSuccessMicrousd: null,
      learnedCostPerSuccessMicrousd: null,
      staticRewardMean: null,
      learnedRewardMean: null,
      claimStatus: claim.status,
      segmentCount: 0,
      costComponentsTotal: 0,
    };
  }
  const { samples, summary } = await loadEvidenceForRun(input, claim);
  const eligibleAliases = policyEligibleAliases(
    claim.policyDocumentText ?? "",
    claim.allowlist,
  );
  const fits = fitSegmentUtilities(samples, claim.config ?? DISABLED_ADAPTIVE_CONFIG);
  const drafts = buildSegmentDrafts(fits, {
    promotedAliases: new Set(claim.promotedAliases),
    eligibleAliases,
    baselineAlias: claim.pool === "all" ? BASELINE_ALIAS : MODEL_POOLS[claim.pool].baseline,
  });
  const { gate } = evaluateEvidence(samples, claim);
  const gateSummary = gateEvidence(gate, drafts, summary);
  const result = await materializeAdaptiveRun(input, claim, samples, drafts, gateSummary, summary);
  return {
    ...gateSummary,
    claimStatus: claim.status,
    segmentCount: result.decision === "eligible" ? drafts.length : 0,
    costComponentsTotal: ledgerTotalMicrousd(buildCostLedger({ primaryMicrousd: 0 })),
  };
}

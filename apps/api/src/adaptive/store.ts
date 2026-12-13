/**
 * D1 authority for Stage-5 adaptive routing (ADR-0011 D1/D6/D8/D9).
 *
 * State transitions are conditional updates paired with deterministic-id
 * audit appends inside ONE D1 `batch()` (the documented transactional
 * contract), so a transition can never commit without its audit row and
 * Workflow/admin retries are idempotent. Every query is bounded and
 * indexed; metadata/numeric columns only.
 * Source: https://developers.cloudflare.com/d1/worker-api/d1-database/
 */
import type { ModelPool, RouterAdaptiveCohort } from "@ai-smart-router/shared";
import type {
  AdaptiveAuditRow,
  AdaptiveAuditWrite,
  AdaptiveConfig,
  AdaptiveDeploymentRow,
  AdaptivePoolDeploymentRow,
  AdaptivePoolServingRow,
  AdaptiveObservationWrite,
  AdaptivePoolObservationWrite,
  AdaptiveOutcomeWrite,
  AdaptiveRunRow,
  AdaptiveSegmentRouteRow,
  AdaptiveConfigRow,
  ModelPromotionRow,
  StoredAdaptiveOutcome,
} from "./types";
import { DISABLED_ADAPTIVE_CONFIG, parseAdaptiveConfigRow } from "./types";
import { splitForHoldoutBps, type LearnerSample } from "./learner";
import { taskFamilyComponents, segmentKey as buildSegmentKey } from "./segments";
import type { TaskClass } from "../routing/policy";

const AUDIT_COLUMNS = `id, project_id, actor_key_id, actor_pseudonym, action,
  target_type, target_id, before_hash, after_hash, reason, created_at`;

const PROMOTION_COLUMNS = `id, project_id, alias, state, evidence_source, evidence_id,
  evidence_hash, evidence_sample_count, accepted_by_key_id, accepted_pseudonym,
  accept_reason, retired_by_key_id, retired_pseudonym, retire_reason,
  accepted_at, retired_at, updated_at`;

const RUN_COLUMNS = `id, project_id, pool, source, source_policy_version, source_policy_hash,
  state, config_snapshot, config_hash, train_window_start, train_window_end,
  holdout_window_start, holdout_window_end, train_count, holdout_count,
  static_holdout_n, learned_holdout_n, static_quality_lcb, learned_quality_lcb,
  static_reward_mean, learned_reward_mean, static_error_rate, learned_error_rate,
  static_p95_latency_ms, learned_p95_latency_ms, static_cost_per_success_microusd,
  learned_cost_per_success_microusd, cost_reduction_bps, cost_components,
  segment_count, decision, rejection_code, failure_code, draft_hash,
  created_at, finished_at, updated_at`;

const SEGMENT_COLUMNS = `run_id, segment_key, selected_alias, safe_alias, exploration_alias,
  samples_train, reward_mean, reward_lcb, uncertainty, success_rate, error_rate,
  p95_latency_ms, cost_per_success_microusd, total_cost_microusd, confident, created_at`;

const DEPLOYMENT_COLUMNS = `id, project_id, run_id, state, source_policy_version,
  source_policy_hash, previous_policy_version, previous_policy_hash,
  activated_by_key_id, activated_pseudonym, activation_reason, activated_at,
  reverted_by_key_id, reverted_pseudonym, revert_reason, reverted_at, updated_at`;

const POOL_DEPLOYMENT_COLUMNS = `id, project_id, pool, run_id, state,
  source_policy_version, source_policy_hash, previous_policy_version,
  previous_policy_hash, staged_by_key_id, staged_pseudonym, stage_reason,
  staged_at, reverted_by_key_id, reverted_pseudonym, revert_reason,
  reverted_at, updated_at`;

/** Bounded evidence page size for the training Workflow (D1 pressure). */
export const ADAPTIVE_EVIDENCE_PAGE = 500;
/** Hard cap on evidence pages per run. */
export const ADAPTIVE_EVIDENCE_MAX_PAGES = 20;
/** Global adaptive + experiment sample ceiling per run. */
export const ADAPTIVE_EVIDENCE_MAX_SAMPLES =
  ADAPTIVE_EVIDENCE_PAGE * ADAPTIVE_EVIDENCE_MAX_PAGES;

export interface DriftArmStats {
  n: number;
  successes: number;
  errorRate: number;
  p95DurationMs: number | null;
  costPerSuccessMicrousd: number | null;
  labeledN: number;
  meanReward: number | null;
}

function rowStrOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function rowNumOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function rowToConfigRow(row: Record<string, unknown>): AdaptiveConfigRow {
  return {
    enabled: Number(row.enabled) === 1,
    minTrainSamples: Number(row.min_train_samples),
    minHoldoutSamples: Number(row.min_holdout_samples),
    qualityMargin: Number(row.quality_margin),
    maxUncertainty: Number(row.max_uncertainty),
    holdoutBps: Number(row.holdout_bps),
    explorationBps: Number(row.exploration_bps),
    driftMinSamples: Number(row.drift_min_samples),
    driftMaxQualityDrop: Number(row.drift_max_quality_drop),
    driftMaxErrorDelta: Number(row.drift_max_error_delta),
    requiredCostReductionBps: Number(row.required_cost_reduction_bps),
    retentionDays: Number(row.retention_days),
    updatedAt: Number(row.updated_at),
  };
}

function rowToPromotion(row: Record<string, unknown>): ModelPromotionRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    alias: String(row.alias),
    state: String(row.state) as ModelPromotionRow["state"],
    evidenceSource: String(row.evidence_source) as ModelPromotionRow["evidenceSource"],
    evidenceId: String(row.evidence_id),
    evidenceHash: String(row.evidence_hash),
    evidenceSampleCount: Number(row.evidence_sample_count),
    acceptedByKeyId: rowStrOrNull(row.accepted_by_key_id),
    acceptedPseudonym: String(row.accepted_pseudonym),
    acceptReason: String(row.accept_reason),
    retiredByKeyId: rowStrOrNull(row.retired_by_key_id),
    retiredPseudonym: rowStrOrNull(row.retired_pseudonym),
    retireReason: rowStrOrNull(row.retire_reason),
    acceptedAt: Number(row.accepted_at),
    retiredAt: rowNumOrNull(row.retired_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToRun(row: Record<string, unknown>): AdaptiveRunRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    pool: String(row.pool) as ModelPool,
    source: String(row.source) as AdaptiveRunRow["source"],
    sourcePolicyVersion: String(row.source_policy_version),
    sourcePolicyHash: String(row.source_policy_hash),
    state: String(row.state) as AdaptiveRunRow["state"],
    configSnapshotText: String(row.config_snapshot),
    configHash: String(row.config_hash),
    trainWindowStart: Number(row.train_window_start),
    trainWindowEnd: Number(row.train_window_end),
    holdoutWindowStart: Number(row.holdout_window_start),
    holdoutWindowEnd: Number(row.holdout_window_end),
    trainCount: Number(row.train_count),
    holdoutCount: Number(row.holdout_count),
    staticHoldoutN: Number(row.static_holdout_n),
    learnedHoldoutN: Number(row.learned_holdout_n),
    staticQualityLcb: rowNumOrNull(row.static_quality_lcb),
    learnedQualityLcb: rowNumOrNull(row.learned_quality_lcb),
    staticRewardMean: rowNumOrNull(row.static_reward_mean),
    learnedRewardMean: rowNumOrNull(row.learned_reward_mean),
    staticErrorRate: rowNumOrNull(row.static_error_rate),
    learnedErrorRate: rowNumOrNull(row.learned_error_rate),
    staticP95LatencyMs: rowNumOrNull(row.static_p95_latency_ms),
    learnedP95LatencyMs: rowNumOrNull(row.learned_p95_latency_ms),
    staticCostPerSuccessMicrousd: rowNumOrNull(row.static_cost_per_success_microusd),
    learnedCostPerSuccessMicrousd: rowNumOrNull(row.learned_cost_per_success_microusd),
    costReductionBps: rowNumOrNull(row.cost_reduction_bps),
    costComponentsText: String(row.cost_components),
    segmentCount: Number(row.segment_count),
    decision: String(row.decision) as AdaptiveRunRow["decision"],
    rejectionCode: rowStrOrNull(row.rejection_code),
    failureCode: rowStrOrNull(row.failure_code),
    draftHash: rowStrOrNull(row.draft_hash),
    createdAt: Number(row.created_at),
    finishedAt: rowNumOrNull(row.finished_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToSegmentRoute(row: Record<string, unknown>): AdaptiveSegmentRouteRow {
  return {
    runId: String(row.run_id),
    segmentKey: String(row.segment_key),
    selectedAlias: String(row.selected_alias),
    safeAlias: String(row.safe_alias),
    explorationAlias: rowStrOrNull(row.exploration_alias),
    samplesTrain: Number(row.samples_train),
    rewardMean: rowNumOrNull(row.reward_mean),
    rewardLcb: rowNumOrNull(row.reward_lcb),
    uncertainty: Number(row.uncertainty),
    successRate: rowNumOrNull(row.success_rate),
    errorRate: rowNumOrNull(row.error_rate),
    p95LatencyMs: rowNumOrNull(row.p95_latency_ms),
    costPerSuccessMicrousd: rowNumOrNull(row.cost_per_success_microusd),
    totalCostMicrousd: Number(row.total_cost_microusd),
    confident: Number(row.confident) === 1,
    createdAt: Number(row.created_at),
  };
}

function rowToDeployment(row: Record<string, unknown>): AdaptiveDeploymentRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    state: String(row.state) as AdaptiveDeploymentRow["state"],
    sourcePolicyVersion: String(row.source_policy_version),
    sourcePolicyHash: String(row.source_policy_hash),
    previousPolicyVersion: String(row.previous_policy_version),
    previousPolicyHash: String(row.previous_policy_hash),
    activatedByKeyId: rowStrOrNull(row.activated_by_key_id),
    activatedPseudonym: String(row.activated_pseudonym),
    activationReason: String(row.activation_reason),
    activatedAt: Number(row.activated_at),
    revertedByKeyId: rowStrOrNull(row.reverted_by_key_id),
    revertedPseudonym: rowStrOrNull(row.reverted_pseudonym),
    revertReason: rowStrOrNull(row.revert_reason),
    revertedAt: rowNumOrNull(row.reverted_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToPoolDeployment(row: Record<string, unknown>): AdaptivePoolDeploymentRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    pool: String(row.pool) as AdaptivePoolDeploymentRow["pool"],
    runId: String(row.run_id),
    state: String(row.state) as AdaptivePoolDeploymentRow["state"],
    sourcePolicyVersion: String(row.source_policy_version),
    sourcePolicyHash: String(row.source_policy_hash),
    previousPolicyVersion: String(row.previous_policy_version),
    previousPolicyHash: String(row.previous_policy_hash),
    stagedByKeyId: rowStrOrNull(row.staged_by_key_id),
    stagedPseudonym: String(row.staged_pseudonym),
    stageReason: String(row.stage_reason),
    stagedAt: Number(row.staged_at),
    revertedByKeyId: rowStrOrNull(row.reverted_by_key_id),
    revertedPseudonym: rowStrOrNull(row.reverted_pseudonym),
    revertReason: rowStrOrNull(row.revert_reason),
    revertedAt: rowNumOrNull(row.reverted_at),
    updatedAt: Number(row.updated_at),
  };
}

function auditValues(event: AdaptiveAuditWrite): unknown[] {
  return [
    event.id,
    event.projectId,
    event.actorKeyId,
    event.actorPseudonym,
    event.action,
    event.targetType,
    event.targetId,
    event.beforeHash,
    event.afterHash,
    event.reason,
    event.createdAt,
  ];
}

export interface AdaptiveStoreInterface {
  getConfig(projectId: string): Promise<{ config: AdaptiveConfig; updatedAt: number | null }>;
  updateConfig(
    projectId: string,
    row: {
      enabled: number;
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
      updatedByKeyId: string;
      updatedAt: number;
    },
    audit: AdaptiveAuditWrite,
  ): Promise<void>;
  listPromotions(projectId: string, limit: number, offset: number): Promise<ModelPromotionRow[]>;
  listPoolPromotions(projectId: string, pool: Exclude<ModelPool, "all">, limit: number, offset: number): Promise<ModelPromotionRow[]>;
  promotionForAlias(projectId: string, alias: string): Promise<ModelPromotionRow | null>;
  acceptedAliases(projectId: string, aliases: readonly string[]): Promise<Set<string>>;
  acceptedPoolAliases(projectId: string, pool: Exclude<ModelPool, "all">, aliases: readonly string[]): Promise<Set<string>>;
  acceptPromotion(
    row: {
      id: string;
      projectId: string;
      alias: string;
      evidenceSource: string;
      evidenceId: string;
      evidenceHash: string;
      evidenceSampleCount: number;
      acceptedByKeyId: string;
      acceptedPseudonym: string;
      acceptReason: string;
      acceptedAt: number;
    },
    audit: AdaptiveAuditWrite,
  ): Promise<boolean>;
  retirePromotion(
    projectId: string,
    alias: string,
    actor: { keyId: string; pseudonym: string },
    reason: string,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean>;
  acceptPoolPromotion(
    pool: Exclude<ModelPool, "all">,
    row: Parameters<AdaptiveStoreInterface["acceptPromotion"]>[0],
    audit: AdaptiveAuditWrite,
  ): Promise<boolean>;
  retirePoolPromotion(
    projectId: string,
    pool: Exclude<ModelPool, "all">,
    alias: string,
    actor: { keyId: string; pseudonym: string },
    reason: string,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean>;
  claimRun(
    row: {
      id: string;
      projectId: string;
      pool: ModelPool;
      source: string;
      sourcePolicyVersion: string;
      sourcePolicyHash: string;
      configSnapshotText: string;
      configHash: string;
      trainWindowStart: number;
      trainWindowEnd: number;
      holdoutWindowStart: number;
      holdoutWindowEnd: number;
      createdAt: number;
    },
    audit: AdaptiveAuditWrite,
  ): Promise<boolean>;
  findRun(projectId: string, runId: string): Promise<AdaptiveRunRow | null>;
  listRuns(projectId: string, limit: number): Promise<AdaptiveRunRow[]>;
  materializeRun(
    runId: string,
    metrics: {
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
      decision: "eligible" | "rejected";
      rejectionCode: string | null;
      draftHash: string | null;
    },
    segments: Array<Omit<AdaptiveSegmentRouteRow, "runId" | "createdAt">>,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean>;
  failRun(projectId: string, runId: string, failureCode: string, nowMs: number): Promise<void>;
  segmentRoutesForRun(runId: string): Promise<AdaptiveSegmentRouteRow[]>;
  segmentRoute(runId: string, segmentKey: string): Promise<AdaptiveSegmentRouteRow | null>;
  findActiveDeployment(projectId: string): Promise<AdaptiveDeploymentRow | null>;
  findActivePoolServing(projectId: string, pool: Exclude<ModelPool, "all">): Promise<AdaptivePoolServingRow | null>;
  poolCanaryBps(projectId: string, pool: Exclude<ModelPool, "all">): Promise<number>;
  setPoolCanaryBps(
    projectId: string, pool: Exclude<ModelPool, "all">, canaryBps: number,
    actor: { keyId: string; pseudonym: string }, reason: string, auditId: string, nowMs: number,
  ): Promise<boolean>;
  revertPoolServing(
    projectId: string, pool: Exclude<ModelPool, "all">,
    actor: { keyId: string | null; pseudonym: string }, reason: string,
    auditId: string, nowMs: number,
  ): Promise<boolean>;
  findDeploymentHead(projectId: string): Promise<AdaptiveDeploymentRow | null>;
  findPoolDeploymentHead(projectId: string, pool: Exclude<ModelPool, "all">): Promise<AdaptivePoolDeploymentRow | null>;
  stagePoolDeployment(
    row: Omit<AdaptivePoolDeploymentRow, "state" | "revertedByKeyId" | "revertedPseudonym" | "revertReason" | "revertedAt">,
    auditId: string,
  ): Promise<boolean>;
  revertPoolDeployment(
    projectId: string,
    pool: Exclude<ModelPool, "all">,
    actor: { keyId: string; pseudonym: string },
    reason: string,
    auditId: string,
    nowMs: number,
  ): Promise<boolean>;
  activateDeployment(
    row: Omit<AdaptiveDeploymentRow, "revertedByKeyId" | "revertedPseudonym" | "revertReason" | "revertedAt" | "updatedAt" | "state"> & { updatedAt: number },
    audit: AdaptiveAuditWrite,
  ): Promise<boolean>;
  revertDeployment(
    projectId: string,
    actor: { keyId: string | null; pseudonym: string },
    reason: string,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean>;
  insertObservation(observation: AdaptiveObservationWrite): Promise<void>;
  insertPoolObservation(observation: AdaptivePoolObservationWrite): Promise<void>;
  observationForRequest(
    projectId: string,
    requestId: string,
  ): Promise<{ runId: string; cohort: RouterAdaptiveCohort; pool: ModelPool } | null>;
  insertOutcome(outcome: AdaptiveOutcomeWrite): Promise<boolean>;
  outcomeForReplay(
    projectId: string,
    requestId: string,
    signalType: string,
  ): Promise<StoredAdaptiveOutcome | null>;
  outcomeByIdempotencyKey(projectId: string, key: string): Promise<StoredAdaptiveOutcome | null>;
  appendAudit(event: AdaptiveAuditWrite): Promise<void>;
  listAudit(
    projectId: string,
    limit: number,
    before?: { createdAt: number; id: string },
  ): Promise<AdaptiveAuditRow[]>;
  completedExperimentIds(projectId: string, pool?: ModelPool): Promise<string[]>;
  loadAdaptiveEvidence(
    derivationKey: string,
    projectId: string,
    holdoutBps: number,
    windowStart: number,
    nowMs: number,
    pool?: ModelPool,
  ): Promise<LearnerSample[]>;
  loadExperimentEvidence(
    derivationKey: string,
    projectId: string,
    holdoutBps: number,
    nowMs: number,
    maxSamples: number,
    pool?: ModelPool,
  ): Promise<LearnerSample[]>;
  driftArmStats(
    deploymentId: string,
    activatedAt: number,
    cohorts: readonly RouterAdaptiveCohort[],
    pool?: ModelPool,
  ): Promise<DriftArmStats>;
  listActiveDeploymentPage(
    limit: number,
    after?: { projectId: string; id: string },
  ): Promise<Array<{ id: string; projectId: string; activatedAt: number }>>;
  listActivePoolServingPage(
    limit: number, after?: { projectId: string; pool: Exclude<ModelPool, "all">; id: string },
  ): Promise<Array<AdaptivePoolServingRow>>;
  deleteOlderThan(projectId: string, cutoffMs: number): Promise<number>;
  listRetentionPolicies(
    limit: number,
    afterProjectId?: string,
  ): Promise<Array<{ projectId: string; retentionDays: number }>>;
  acceptedPolicyHead(projectId: string): Promise<{ version: string; docHash: string; documentText: string } | null>;
  projectAllowlist(projectId: string): Promise<readonly string[]>;
  listEnabledProjectIds(limit: number, afterProjectId?: string): Promise<string[]>;
  experimentById(
    projectId: string,
    experimentId: string,
  ): Promise<{ id: string; projectId: string; pool: ModelPool; state: string } | null>;
  experimentTreatmentAliasCount(experimentId: string, alias: string, pool?: ModelPool): Promise<number>;
  experimentCohortAliasCounts(
    experimentId: string,
    alias: string,
    pool?: ModelPool,
  ): Promise<{ treatment: number; control: number }>;
  shadowEvidence(
    projectId: string,
    alias: string,
  ): Promise<{ n: number; valid: number; meanLatencyMs: number; meanMicrousd: number }>;
}

export class D1AdaptiveStore implements AdaptiveStoreInterface {
  constructor(
    private readonly db: D1Database,
    private readonly pageLimit: number = ADAPTIVE_EVIDENCE_PAGE,
    private readonly maxPages: number = ADAPTIVE_EVIDENCE_MAX_PAGES,
  ) {}

  async getConfig(projectId: string): Promise<{ config: AdaptiveConfig; updatedAt: number | null }> {
    const row = await this.db
      .prepare(`SELECT * FROM adaptive_config WHERE project_id = ?1 LIMIT 1`)
      .bind(projectId)
      .first<Record<string, unknown>>();
    if (row === null) return { config: DISABLED_ADAPTIVE_CONFIG, updatedAt: null };
    return { config: parseAdaptiveConfigRow(rowToConfigRow(row)), updatedAt: Number(row.updated_at) };
  }

  async updateConfig(
    projectId: string,
    row: {
      enabled: number;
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
      updatedByKeyId: string;
      updatedAt: number;
    },
    audit: AdaptiveAuditWrite,
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO adaptive_config (
             project_id, enabled, safe_selector, min_train_samples, min_holdout_samples,
             quality_margin, max_uncertainty, holdout_bps, exploration_bps,
             drift_min_samples, drift_max_quality_drop, drift_max_error_delta,
             required_cost_reduction_bps, retention_days, updated_by_key_id, updated_at, created_at
           ) VALUES (?1,?2,'static:baseline',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)
           ON CONFLICT(project_id) DO UPDATE SET
             enabled = ?2, min_train_samples = ?3, min_holdout_samples = ?4,
             quality_margin = ?5, max_uncertainty = ?6, holdout_bps = ?7,
             exploration_bps = ?8, drift_min_samples = ?9, drift_max_quality_drop = ?10,
             drift_max_error_delta = ?11, required_cost_reduction_bps = ?12,
             retention_days = ?13, updated_by_key_id = ?14, updated_at = ?15`,
        )
        .bind(
          projectId,
          row.enabled,
          row.minTrainSamples,
          row.minHoldoutSamples,
          row.qualityMargin,
          row.maxUncertainty,
          row.holdoutBps,
          row.explorationBps,
          row.driftMinSamples,
          row.driftMaxQualityDrop,
          row.driftMaxErrorDelta,
          row.requiredCostReductionBps,
          row.retentionDays,
          row.updatedByKeyId,
          row.updatedAt,
        ),
      this.db
        .prepare(
          `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(...auditValues(audit)),
    ]);
  }

  async listPromotions(projectId: string, limit: number, offset: number): Promise<ModelPromotionRow[]> {
    const result = await this.db
      .prepare(
        `SELECT ${PROMOTION_COLUMNS} FROM model_promotions
         WHERE project_id = ?1 ORDER BY accepted_at DESC, alias ASC LIMIT ?2 OFFSET ?3`,
      )
      .bind(projectId, limit, offset)
      .all<Record<string, unknown>>();
    return result.results.map(rowToPromotion);
  }

  async listPoolPromotions(projectId: string, pool: Exclude<ModelPool, "all">, limit: number, offset: number): Promise<ModelPromotionRow[]> {
    const result = await this.db.prepare(
      `SELECT ${PROMOTION_COLUMNS} FROM model_pool_promotions
       WHERE project_id = ?1 AND pool = ?2 ORDER BY accepted_at DESC, alias ASC LIMIT ?3 OFFSET ?4`,
    ).bind(projectId, pool, limit, offset).all<Record<string, unknown>>();
    return result.results.map(rowToPromotion);
  }

  async promotionForAlias(projectId: string, alias: string): Promise<ModelPromotionRow | null> {
    const row = await this.db
      .prepare(
        `SELECT ${PROMOTION_COLUMNS} FROM model_promotions
         WHERE project_id = ?1 AND alias = ?2 LIMIT 1`,
      )
      .bind(projectId, alias)
      .first<Record<string, unknown>>();
    return row === null ? null : rowToPromotion(row);
  }

  async acceptedAliases(projectId: string, aliases: readonly string[]): Promise<Set<string>> {
    if (aliases.length === 0) return new Set();
    const placeholders = aliases.map((_, index) => `?${index + 2}`).join(",");
    const result = await this.db
      .prepare(
        `SELECT alias FROM model_promotions
         WHERE project_id = ?1 AND state = 'accepted' AND alias IN (${placeholders})`,
      )
      .bind(projectId, ...aliases)
      .all<{ alias: string }>();
    return new Set(result.results.map((row) => String(row.alias)));
  }

  async acceptedPoolAliases(projectId: string, pool: Exclude<ModelPool, "all">, aliases: readonly string[]): Promise<Set<string>> {
    if (aliases.length === 0) return new Set();
    const placeholders = aliases.map((_, index) => `?${index + 3}`).join(",");
    const result = await this.db.prepare(
      `SELECT alias FROM model_pool_promotions
       WHERE project_id = ?1 AND pool = ?2 AND state = 'accepted' AND alias IN (${placeholders})`,
    ).bind(projectId, pool, ...aliases).all<{ alias: string }>();
    return new Set(result.results.map((row) => String(row.alias)));
  }

  async acceptPromotion(
    row: {
      id: string;
      projectId: string;
      alias: string;
      evidenceSource: string;
      evidenceId: string;
      evidenceHash: string;
      evidenceSampleCount: number;
      acceptedByKeyId: string;
      acceptedPseudonym: string;
      acceptReason: string;
      acceptedAt: number;
    },
    audit: AdaptiveAuditWrite,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE NOT EXISTS (
             SELECT 1 FROM model_promotions
             WHERE project_id = ?12 AND alias = ?13 AND state = 'accepted'
           )`,
        )
        .bind(...auditValues(audit), row.projectId, row.alias),
      this.db
        .prepare(
          `INSERT INTO model_promotions (
             id, project_id, alias, state, evidence_source, evidence_id, evidence_hash,
             evidence_sample_count, accepted_by_key_id, accepted_pseudonym, accept_reason,
             accepted_at, updated_at
           ) SELECT ?1,?2,?3,'accepted',?4,?5,?6,?7,?8,?9,?10,?11,?11
             WHERE EXISTS (
               SELECT 1 FROM adaptive_audit_events
               WHERE id = ?12 AND project_id = ?2
                 AND action = 'model_promotion_accepted' AND target_id = ?3
             )
           ON CONFLICT(project_id, alias) DO UPDATE SET
             state = 'accepted', evidence_source = ?4, evidence_id = ?5,
             evidence_hash = ?6, evidence_sample_count = ?7,
             accepted_by_key_id = ?8, accepted_pseudonym = ?9, accept_reason = ?10,
             accepted_at = ?11, retired_by_key_id = NULL, retired_pseudonym = NULL,
             retire_reason = NULL, retired_at = NULL, updated_at = ?11
           WHERE model_promotions.state = 'retired'`,
        )
        .bind(
          row.id,
          row.projectId,
          row.alias,
          row.evidenceSource,
          row.evidenceId,
          row.evidenceHash,
          row.evidenceSampleCount,
          row.acceptedByKeyId,
          row.acceptedPseudonym,
          row.acceptReason,
          row.acceptedAt,
          audit.id,
        ),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async retirePromotion(
    projectId: string,
    alias: string,
    actor: { keyId: string; pseudonym: string },
    reason: string,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (
             SELECT 1 FROM model_promotions
             WHERE project_id = ?12 AND alias = ?13 AND state = 'accepted'
           )`,
        )
        .bind(...auditValues(audit), projectId, alias),
      this.db
        .prepare(
          `UPDATE model_promotions SET
             state = 'retired', retired_by_key_id = ?3, retired_pseudonym = ?4,
             retire_reason = ?5, retired_at = ?6, updated_at = ?6
           WHERE project_id = ?1 AND alias = ?2 AND state = 'accepted'
             AND EXISTS (SELECT 1 FROM adaptive_audit_events WHERE id = ?7)`,
        )
        .bind(projectId, alias, actor.keyId, actor.pseudonym, reason, nowMs, audit.id),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async acceptPoolPromotion(
    pool: Exclude<ModelPool, "all">,
    row: Parameters<AdaptiveStoreInterface["acceptPromotion"]>[0],
    audit: AdaptiveAuditWrite,
  ): Promise<boolean> {
    if (row.evidenceSource !== "stage4_experiment" || audit.targetId !== `${pool}:${row.alias}`) return false;
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
         SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
         WHERE NOT EXISTS (
           SELECT 1 FROM model_pool_promotions
           WHERE project_id = ?12 AND pool = ?13 AND alias = ?14 AND state = 'accepted'
         )`,
      ).bind(...auditValues(audit), row.projectId, pool, row.alias),
      this.db.prepare(
        `INSERT INTO model_pool_promotions (
           id, project_id, pool, alias, state, evidence_source, evidence_id, evidence_hash,
           evidence_sample_count, accepted_by_key_id, accepted_pseudonym, accept_reason,
           accepted_at, updated_at
         ) SELECT ?1,?2,?3,?4,'accepted','stage4_experiment',?5,?6,?7,?8,?9,?10,?11,?11
           WHERE EXISTS (
             SELECT 1 FROM adaptive_audit_events
             WHERE id = ?12 AND project_id = ?2
               AND action = 'model_promotion_accepted' AND target_id = ?13
           )
         ON CONFLICT(project_id, pool, alias) DO UPDATE SET
           state = 'accepted', evidence_id = ?5, evidence_hash = ?6,
           evidence_sample_count = ?7, accepted_by_key_id = ?8,
           accepted_pseudonym = ?9, accept_reason = ?10, accepted_at = ?11,
           retired_by_key_id = NULL, retired_pseudonym = NULL,
           retire_reason = NULL, retired_at = NULL, updated_at = ?11
         WHERE model_pool_promotions.state = 'retired'`,
      ).bind(row.id, row.projectId, pool, row.alias, row.evidenceId, row.evidenceHash,
        row.evidenceSampleCount, row.acceptedByKeyId, row.acceptedPseudonym,
        row.acceptReason, row.acceptedAt, audit.id, audit.targetId),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async retirePoolPromotion(
    projectId: string,
    pool: Exclude<ModelPool, "all">,
    alias: string,
    actor: { keyId: string; pseudonym: string },
    reason: string,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean> {
    if (audit.targetId !== `${pool}:${alias}`) return false;
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
         SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
         WHERE EXISTS (
           SELECT 1 FROM model_pool_promotions
           WHERE project_id = ?12 AND pool = ?13 AND alias = ?14 AND state = 'accepted'
         )`,
      ).bind(...auditValues(audit), projectId, pool, alias),
      this.db.prepare(
        `UPDATE model_pool_promotions SET
           state = 'retired', retired_by_key_id = ?4, retired_pseudonym = ?5,
           retire_reason = ?6, retired_at = ?7, updated_at = ?7
         WHERE project_id = ?1 AND pool = ?2 AND alias = ?3 AND state = 'accepted'
           AND EXISTS (SELECT 1 FROM adaptive_audit_events WHERE id = ?8)`,
      ).bind(projectId, pool, alias, actor.keyId, actor.pseudonym, reason, nowMs, audit.id),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async claimRun(
    row: {
      id: string;
      projectId: string;
      pool: ModelPool;
      source: string;
      sourcePolicyVersion: string;
      sourcePolicyHash: string;
      configSnapshotText: string;
      configHash: string;
      trainWindowStart: number;
      trainWindowEnd: number;
      holdoutWindowStart: number;
      holdoutWindowEnd: number;
      createdAt: number;
    },
    audit: AdaptiveAuditWrite,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO adaptive_runs (
             id, project_id, pool, source, source_policy_version, source_policy_hash,
             state, config_snapshot, config_hash, train_window_start, train_window_end,
             holdout_window_start, holdout_window_end, cost_components, decision,
             created_at, updated_at
           ) VALUES (?1,?2,?3,?4,?5,?6,'running',?7,?8,?9,?10,?11,?12,'{"schema":1}','rejected',?13,?13)
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(
          row.id,
          row.projectId,
          row.pool,
          row.source,
          row.sourcePolicyVersion,
          row.sourcePolicyHash,
          row.configSnapshotText,
          row.configHash,
          row.trainWindowStart,
          row.trainWindowEnd,
          row.holdoutWindowStart,
          row.holdoutWindowEnd,
          row.createdAt,
        ),
      this.db
        .prepare(
          `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (
             SELECT 1 FROM adaptive_runs
             WHERE id = ?12 AND project_id = ?13 AND pool = ?14 AND state = 'running'
           )
             AND NOT EXISTS (
               SELECT 1 FROM adaptive_audit_events WHERE id = ?1
             )`,
        )
        .bind(...auditValues(audit), row.id, row.projectId, row.pool),
    ]);
    return Number(results[0]?.meta.changes ?? 0) === 1;
  }

  async findRun(projectId: string, runId: string): Promise<AdaptiveRunRow | null> {
    const row = await this.db
      .prepare(`SELECT ${RUN_COLUMNS} FROM adaptive_runs WHERE project_id = ?1 AND id = ?2 LIMIT 1`)
      .bind(projectId, runId)
      .first<Record<string, unknown>>();
    return row === null ? null : rowToRun(row);
  }

  async listRuns(projectId: string, limit: number): Promise<AdaptiveRunRow[]> {
    const result = await this.db
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM adaptive_runs
         WHERE project_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2`,
      )
      .bind(projectId, limit)
      .all<Record<string, unknown>>();
    return result.results.map(rowToRun);
  }

  async materializeRun(
    runId: string,
    metrics: {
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
      decision: "eligible" | "rejected";
      rejectionCode: string | null;
      draftHash: string | null;
    },
    segments: Array<Omit<AdaptiveSegmentRouteRow, "runId" | "createdAt">>,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean> {
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (
             SELECT 1 FROM adaptive_runs
             WHERE id = ?12 AND project_id = ?13 AND state = 'running'
           )
           AND NOT EXISTS (SELECT 1 FROM adaptive_audit_events WHERE id = ?1)`,
        )
        .bind(...auditValues(audit), runId, audit.projectId),
      ...segments.map((segment) =>
        this.db
          .prepare(
            `INSERT INTO adaptive_segment_routes (${SEGMENT_COLUMNS})
             SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16
             WHERE EXISTS (
               SELECT 1 FROM adaptive_audit_events
               WHERE id = ?17 AND project_id = ?18
                 AND action = 'adaptive_run_materialized' AND target_id = ?1
             )
             AND EXISTS (
               SELECT 1 FROM adaptive_runs
               WHERE id = ?1 AND project_id = ?18 AND state = 'running'
             )
             ON CONFLICT(run_id, segment_key) DO UPDATE SET
               selected_alias = ?3, safe_alias = ?4, exploration_alias = ?5,
               samples_train = ?6, reward_mean = ?7, reward_lcb = ?8, uncertainty = ?9,
               success_rate = ?10, error_rate = ?11, p95_latency_ms = ?12,
               cost_per_success_microusd = ?13, total_cost_microusd = ?14, confident = ?15`,
          )
          .bind(
            runId,
            segment.segmentKey,
            segment.selectedAlias,
            segment.safeAlias,
            segment.explorationAlias,
            segment.samplesTrain,
            segment.rewardMean,
            segment.rewardLcb,
            segment.uncertainty,
            segment.successRate,
            segment.errorRate,
            segment.p95LatencyMs,
            segment.costPerSuccessMicrousd,
            segment.totalCostMicrousd,
            segment.confident ? 1 : 0,
            nowMs,
            audit.id,
            audit.projectId,
          ),
      ),
      this.db
        .prepare(
          `UPDATE adaptive_runs SET
             state = ?2, decision = ?3, rejection_code = ?4, draft_hash = ?5,
             train_count = ?6, holdout_count = ?7, static_holdout_n = ?8,
             learned_holdout_n = ?9, static_quality_lcb = ?10, learned_quality_lcb = ?11,
             static_reward_mean = ?12, learned_reward_mean = ?13, static_error_rate = ?14,
             learned_error_rate = ?15, static_p95_latency_ms = ?16,
             learned_p95_latency_ms = ?17, static_cost_per_success_microusd = ?18,
             learned_cost_per_success_microusd = ?19, cost_reduction_bps = ?20,
             cost_components = ?21, segment_count = ?22, finished_at = ?23, updated_at = ?23
           WHERE id = ?1 AND state = 'running'
             AND EXISTS (SELECT 1 FROM adaptive_audit_events WHERE id = ?24)`,
        )
        .bind(
          runId,
          metrics.decision === "eligible" ? "eligible" : "rejected",
          metrics.decision,
          metrics.rejectionCode,
          metrics.draftHash,
          metrics.trainCount,
          metrics.holdoutCount,
          metrics.staticHoldoutN,
          metrics.learnedHoldoutN,
          metrics.staticQualityLcb,
          metrics.learnedQualityLcb,
          metrics.staticRewardMean,
          metrics.learnedRewardMean,
          metrics.staticErrorRate,
          metrics.learnedErrorRate,
          metrics.staticP95LatencyMs,
          metrics.learnedP95LatencyMs,
          metrics.staticCostPerSuccessMicrousd,
          metrics.learnedCostPerSuccessMicrousd,
          metrics.costReductionBps,
          metrics.costComponentsText,
          metrics.segmentCount,
          nowMs,
          audit.id,
        ),
    ];
    const results = await this.db.batch(statements);
    return Number(results[results.length - 1]?.meta.changes ?? 0) === 1;
  }

  async failRun(projectId: string, runId: string, failureCode: string, nowMs: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE adaptive_runs SET state = 'failed', decision = 'rejected',
           failure_code = ?3, finished_at = ?4, updated_at = ?4
         WHERE project_id = ?1 AND id = ?2 AND state = 'running'`,
      )
      .bind(projectId, runId, failureCode, nowMs)
      .run();
  }

  async segmentRoutesForRun(runId: string): Promise<AdaptiveSegmentRouteRow[]> {
    const result = await this.db
      .prepare(
        `SELECT ${SEGMENT_COLUMNS} FROM adaptive_segment_routes
         WHERE run_id = ?1 ORDER BY segment_key ASC LIMIT 512`,
      )
      .bind(runId)
      .all<Record<string, unknown>>();
    return result.results.map(rowToSegmentRoute);
  }

  async segmentRoute(runId: string, segmentKey: string): Promise<AdaptiveSegmentRouteRow | null> {
    const row = await this.db
      .prepare(
        `SELECT ${SEGMENT_COLUMNS} FROM adaptive_segment_routes
         WHERE run_id = ?1 AND segment_key = ?2 LIMIT 1`,
      )
      .bind(runId, segmentKey)
      .first<Record<string, unknown>>();
    return row === null ? null : rowToSegmentRoute(row);
  }

  async findActiveDeployment(projectId: string): Promise<AdaptiveDeploymentRow | null> {
    const row = await this.db
      .prepare(
        `SELECT ${DEPLOYMENT_COLUMNS} FROM adaptive_deployments
         WHERE project_id = ?1 AND state = 'active'
           AND run_id IN (SELECT id FROM adaptive_runs WHERE pool = 'all') LIMIT 1`,
      )
      .bind(projectId)
      .first<Record<string, unknown>>();
    return row === null ? null : rowToDeployment(row);
  }

  async findActivePoolServing(projectId: string, pool: Exclude<ModelPool, "all">): Promise<AdaptivePoolServingRow | null> {
    const row = await this.db.prepare(
      `SELECT s.id, s.project_id, s.pool, s.run_id, s.deployment_id, s.activated_at
       FROM adaptive_pool_serving_deployments s
       JOIN adaptive_pool_deployments h ON h.id = s.deployment_id
         AND h.project_id = s.project_id AND h.pool = s.pool
         AND h.run_id = s.run_id AND h.staged_at = s.staged_at AND h.state = 'staged'
       JOIN adaptive_runs r ON r.id = s.run_id AND r.project_id = s.project_id
         AND r.pool = s.pool AND r.state = 'eligible' AND r.decision = 'eligible'
       JOIN policies p ON p.project_id = s.project_id AND p.status = 'accepted'
         AND p.version = h.source_policy_version AND p.doc_hash = h.source_policy_hash
       WHERE s.project_id = ?1 AND s.pool = ?2 AND s.state = 'active' LIMIT 1`,
    ).bind(projectId, pool).first<Record<string, unknown>>();
    if (row === null) return null;
    return {
      id: String(row.id), projectId: String(row.project_id),
      pool: String(row.pool) as Exclude<ModelPool, "all">,
      runId: String(row.run_id), deploymentId: String(row.deployment_id),
      activatedAt: Number(row.activated_at),
    };
  }

  async poolCanaryBps(projectId: string, pool: Exclude<ModelPool, "all">): Promise<number> {
    const row = await this.db.prepare(
      `SELECT canary_bps FROM adaptive_pool_rollouts WHERE project_id = ?1 AND pool = ?2 LIMIT 1`,
    ).bind(projectId, pool).first<{ canary_bps: number }>();
    const bps = Number(row?.canary_bps ?? 0);
    return Number.isInteger(bps) && bps >= 0 && bps <= 500 ? bps : 0;
  }

  async setPoolCanaryBps(
    projectId: string, pool: Exclude<ModelPool, "all">, canaryBps: number,
    actor: { keyId: string; pseudonym: string }, reason: string, auditId: string, nowMs: number,
  ): Promise<boolean> {
    if (!Number.isInteger(canaryBps) || canaryBps < 0 || canaryBps > 500 || reason.length < 1 || reason.length > 280) return false;
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO adaptive_pool_rollout_audit
           (id, project_id, pool, actor_key_id, actor_pseudonym,
            before_bps, after_bps, reason, created_at)
         SELECT ?1, p.id, ?3, ?4, ?5,
           COALESCE((SELECT canary_bps FROM adaptive_pool_rollouts
             WHERE project_id = p.id AND pool = ?3), 0), ?6, ?7, ?8
         FROM projects p WHERE p.id = ?2
           AND (?6 = 0 OR (
             EXISTS (SELECT 1 FROM adaptive_pool_serving_deployments s
               WHERE s.project_id = p.id AND s.pool = ?3 AND s.state = 'active')
             AND EXISTS (SELECT 1 FROM adaptive_config cfg
               WHERE cfg.project_id = p.id AND cfg.enabled = 1)
           ))
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_rollout_audit WHERE id = ?1)`,
      ).bind(auditId, projectId, pool, actor.keyId, actor.pseudonym, canaryBps, reason, nowMs),
      this.db.prepare(
        `INSERT INTO adaptive_pool_rollouts
           (project_id, pool, canary_bps, updated_by_key_id, updated_pseudonym, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6
         WHERE EXISTS (SELECT 1 FROM adaptive_pool_rollout_audit a
           WHERE a.id = ?7 AND a.project_id = ?1 AND a.pool = ?2 AND a.after_bps = ?3)
         ON CONFLICT(project_id, pool) DO UPDATE SET
           canary_bps = excluded.canary_bps, updated_by_key_id = excluded.updated_by_key_id,
           updated_pseudonym = excluded.updated_pseudonym, updated_at = excluded.updated_at`,
      ).bind(projectId, pool, canaryBps, actor.keyId, actor.pseudonym, nowMs, auditId),
    ]);
    return Number(results[0]?.meta.changes ?? 0) === 1 && Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async findDeploymentHead(projectId: string): Promise<AdaptiveDeploymentRow | null> {
    const row = await this.db
      .prepare(
        `SELECT ${DEPLOYMENT_COLUMNS} FROM adaptive_deployments
         WHERE project_id = ?1 LIMIT 1`,
      )
      .bind(projectId)
      .first<Record<string, unknown>>();
    return row === null ? null : rowToDeployment(row);
  }

  async findPoolDeploymentHead(projectId: string, pool: Exclude<ModelPool, "all">): Promise<AdaptivePoolDeploymentRow | null> {
    const row = await this.db.prepare(
      `SELECT ${POOL_DEPLOYMENT_COLUMNS} FROM adaptive_pool_deployments
       WHERE project_id = ?1 AND pool = ?2 LIMIT 1`,
    ).bind(projectId, pool).first<Record<string, unknown>>();
    return row === null ? null : rowToPoolDeployment(row);
  }

  /** Records an audited named activation; runtime serving remains all-only. */
  async activatePoolServing(
    input: {
      id: string;
      projectId: string;
      pool: Exclude<ModelPool, "all">;
      deploymentId: string;
      runId: string;
      actorKeyId: string;
      actorPseudonym: string;
      reason: string;
      nowMs: number;
    },
    auditId: string,
  ): Promise<boolean> {
    const { id, projectId, pool, deploymentId, runId, actorKeyId, actorPseudonym, reason, nowMs } = input;
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO adaptive_pool_serving_audit
           (id, serving_id, project_id, pool, run_id, actor_key_id,
            actor_pseudonym, action, reason, created_at)
         SELECT ?1, ?2, h.project_id, h.pool, h.run_id, ?7, ?8, 'activated', ?9, ?10
         FROM adaptive_pool_deployments h
         JOIN adaptive_runs r ON r.id = h.run_id AND r.project_id = h.project_id AND r.pool = h.pool
         JOIN adaptive_config cfg ON cfg.project_id = h.project_id
         JOIN policies p ON p.project_id = h.project_id AND p.status = 'accepted'
           AND p.version = h.source_policy_version AND p.doc_hash = h.source_policy_hash
         WHERE h.id = ?3 AND h.project_id = ?4 AND h.pool = ?5 AND h.run_id = ?6
           AND h.state = 'staged' AND cfg.enabled = 1
           AND COALESCE((SELECT canary_bps FROM adaptive_pool_rollouts
             WHERE project_id = h.project_id AND pool = h.pool), 0) = 0
           AND h.previous_policy_version = h.source_policy_version
           AND h.previous_policy_hash = h.source_policy_hash
           AND r.state = 'eligible' AND r.decision = 'eligible'
           AND r.source_policy_version = h.source_policy_version
           AND r.source_policy_hash = h.source_policy_hash
           AND r.cost_reduction_bps >= cfg.required_cost_reduction_bps
           AND r.static_holdout_n >= cfg.min_holdout_samples
           AND r.learned_holdout_n >= cfg.min_holdout_samples
           AND r.learned_quality_lcb >= r.static_quality_lcb - cfg.quality_margin
           AND EXISTS (SELECT 1 FROM adaptive_segment_routes WHERE run_id = h.run_id)
           AND NOT EXISTS (
             SELECT 1 FROM adaptive_segment_routes s WHERE s.run_id = h.run_id AND (
               (s.selected_alias <> 'static:baseline' AND NOT EXISTS (
                 SELECT 1 FROM model_pool_promotions m WHERE m.project_id = h.project_id
                   AND m.pool = h.pool AND m.alias = s.selected_alias AND m.state = 'accepted'
               )) OR (s.exploration_alias IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM model_pool_promotions m WHERE m.project_id = h.project_id
                   AND m.pool = h.pool AND m.alias = s.exploration_alias AND m.state = 'accepted'
               ))
             )
           )
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_serving_deployments a
             WHERE a.project_id = h.project_id AND a.pool = h.pool AND a.state = 'active')
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_serving_deployments a
             WHERE a.deployment_id = h.id AND a.staged_at = h.staged_at)
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_serving_audit WHERE id = ?1)`,
      ).bind(auditId, id, deploymentId, projectId, pool, runId, actorKeyId, actorPseudonym, reason, nowMs),
      this.db.prepare(
        `INSERT INTO adaptive_pool_serving_deployments
           (id, project_id, pool, run_id, deployment_id, staged_at, state,
            activated_by_key_id, activated_pseudonym, activation_reason,
            activated_at, updated_at)
         SELECT ?1, h.project_id, h.pool, h.run_id, h.id, h.staged_at, 'active',
                ?6, ?7, ?8, ?9, ?9
         FROM adaptive_pool_deployments h
         WHERE h.id = ?2 AND h.project_id = ?3 AND h.pool = ?4 AND h.run_id = ?5
           AND h.state = 'staged'
           AND EXISTS (SELECT 1 FROM adaptive_pool_serving_audit a
             WHERE a.id = ?10 AND a.serving_id = ?1 AND a.project_id = ?3
               AND a.pool = ?4 AND a.run_id = ?5 AND a.action = 'activated')`,
      ).bind(id, deploymentId, projectId, pool, runId, actorKeyId, actorPseudonym, reason, nowMs, auditId),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  /** Reversion atomically disables the canary and records both audit events. */
  async revertPoolServing(
    projectId: string,
    pool: Exclude<ModelPool, "all">,
    actor: { keyId: string | null; pseudonym: string },
    reason: string,
    auditId: string,
    nowMs: number,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO adaptive_pool_serving_audit
           (id, serving_id, project_id, pool, run_id, actor_key_id,
            actor_pseudonym, action, reason, created_at)
         SELECT ?1, id, project_id, pool, run_id, ?4, ?5, 'reverted', ?6, ?7
         FROM adaptive_pool_serving_deployments
         WHERE project_id = ?2 AND pool = ?3 AND state = 'active'
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_serving_audit WHERE id = ?1)`,
      ).bind(auditId, projectId, pool, actor.keyId, actor.pseudonym, reason, nowMs),
      this.db.prepare(
        `UPDATE adaptive_pool_serving_deployments SET state = 'reverted',
           reverted_by_key_id = ?3, reverted_pseudonym = ?4, revert_reason = ?5,
           reverted_at = ?6, updated_at = ?6
         WHERE project_id = ?1 AND pool = ?2 AND state = 'active'
           AND EXISTS (SELECT 1 FROM adaptive_pool_serving_audit a
             WHERE a.id = ?7 AND a.serving_id = adaptive_pool_serving_deployments.id
               AND a.action = 'reverted')`,
      ).bind(projectId, pool, actor.keyId, actor.pseudonym, reason, nowMs, auditId),
      this.db.prepare(
        `INSERT INTO adaptive_pool_rollout_audit
           (id, project_id, pool, actor_key_id, actor_pseudonym,
            before_bps, after_bps, reason, created_at)
         SELECT ?1, r.project_id, r.pool, ?4, ?5, r.canary_bps, 0, ?6, ?7
         FROM adaptive_pool_rollouts r WHERE r.project_id = ?2 AND r.pool = ?3
           AND EXISTS (SELECT 1 FROM adaptive_pool_serving_audit a
             WHERE a.id = ?8 AND a.project_id = ?2 AND a.pool = ?3 AND a.action = 'reverted')`,
      ).bind(`${auditId}:canary`, projectId, pool, actor.keyId, actor.pseudonym, reason, nowMs, auditId),
      this.db.prepare(
        `UPDATE adaptive_pool_rollouts SET canary_bps = 0,
           updated_by_key_id = ?3, updated_pseudonym = ?4, updated_at = ?5
         WHERE project_id = ?1 AND pool = ?2
           AND EXISTS (SELECT 1 FROM adaptive_pool_rollout_audit WHERE id = ?6)`,
      ).bind(projectId, pool, actor.keyId, actor.pseudonym, nowMs, `${auditId}:canary`),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async stagePoolDeployment(
    row: Omit<AdaptivePoolDeploymentRow, "state" | "revertedByKeyId" | "revertedPseudonym" | "revertReason" | "revertedAt">,
    auditId: string,
  ): Promise<boolean> {
    if (
      row.previousPolicyVersion !== row.sourcePolicyVersion ||
      row.previousPolicyHash !== row.sourcePolicyHash
    ) return false;
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO adaptive_pool_deployment_audit
           (id, project_id, pool, actor_key_id, actor_pseudonym, action, run_id, reason, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'staged', ?6, ?7, ?8
         WHERE EXISTS (
           SELECT 1 FROM adaptive_runs r JOIN adaptive_config cfg ON cfg.project_id = r.project_id
           WHERE r.id = ?6 AND r.project_id = ?2 AND r.pool = ?3
             AND r.state = 'eligible' AND r.decision = 'eligible' AND cfg.enabled = 1
             AND r.cost_reduction_bps >= cfg.required_cost_reduction_bps
             AND r.static_holdout_n >= cfg.min_holdout_samples
             AND r.learned_holdout_n >= cfg.min_holdout_samples
             AND r.learned_quality_lcb >= r.static_quality_lcb - cfg.quality_margin
             AND r.source_policy_version = ?9 AND r.source_policy_hash = ?10
         )
         AND EXISTS (
           SELECT 1 FROM policies p WHERE p.project_id = ?2 AND p.status = 'accepted'
             AND p.version = ?9 AND p.doc_hash = ?10
         )
         AND EXISTS (SELECT 1 FROM adaptive_segment_routes WHERE run_id = ?6)
         AND NOT EXISTS (
           SELECT 1 FROM adaptive_segment_routes s
           WHERE s.run_id = ?6 AND (
             (s.selected_alias <> 'static:baseline' AND NOT EXISTS (
               SELECT 1 FROM model_pool_promotions m WHERE m.project_id = ?2
                 AND m.pool = ?3 AND m.alias = s.selected_alias AND m.state = 'accepted'
             )) OR
             (s.exploration_alias IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM model_pool_promotions m WHERE m.project_id = ?2
                 AND m.pool = ?3 AND m.alias = s.exploration_alias AND m.state = 'accepted'
             ))
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM adaptive_pool_deployments
           WHERE project_id = ?2 AND pool = ?3 AND state = 'staged'
         )
         AND NOT EXISTS (SELECT 1 FROM adaptive_pool_deployment_audit WHERE id = ?1)`,
      ).bind(auditId, row.projectId, row.pool, row.stagedByKeyId, row.stagedPseudonym,
        row.runId, row.stageReason, row.stagedAt, row.sourcePolicyVersion, row.sourcePolicyHash),
      this.db.prepare(
        `INSERT INTO adaptive_pool_deployments
           (id, project_id, pool, run_id, state, source_policy_version, source_policy_hash,
            previous_policy_version, previous_policy_hash, staged_by_key_id,
            staged_pseudonym, stage_reason, staged_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, 'staged', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12
         WHERE EXISTS (
           SELECT 1 FROM adaptive_pool_deployment_audit
           WHERE id = ?13 AND project_id = ?2 AND pool = ?3
             AND action = 'staged' AND run_id = ?4
         )
         ON CONFLICT(project_id, pool) DO UPDATE SET
           run_id = ?4, state = 'staged', source_policy_version = ?5,
           source_policy_hash = ?6, previous_policy_version = ?7,
           previous_policy_hash = ?8, staged_by_key_id = ?9,
           staged_pseudonym = ?10, stage_reason = ?11, staged_at = ?12,
           reverted_by_key_id = NULL, reverted_pseudonym = NULL,
           revert_reason = NULL, reverted_at = NULL, updated_at = ?12
         WHERE adaptive_pool_deployments.state = 'reverted'`,
      ).bind(row.id, row.projectId, row.pool, row.runId, row.sourcePolicyVersion,
        row.sourcePolicyHash, row.previousPolicyVersion, row.previousPolicyHash,
        row.stagedByKeyId, row.stagedPseudonym, row.stageReason, row.stagedAt, auditId),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async revertPoolDeployment(
    projectId: string,
    pool: Exclude<ModelPool, "all">,
    actor: { keyId: string; pseudonym: string },
    reason: string,
    auditId: string,
    nowMs: number,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO adaptive_pool_deployment_audit
           (id, project_id, pool, actor_key_id, actor_pseudonym, action, run_id, reason, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'reverted', run_id, ?6, ?7
         FROM adaptive_pool_deployments
         WHERE project_id = ?2 AND pool = ?3 AND state = 'staged'
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_serving_deployments a
             WHERE a.project_id = ?2 AND a.pool = ?3 AND a.state = 'active')
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_deployment_audit WHERE id = ?1)`,
      ).bind(auditId, projectId, pool, actor.keyId, actor.pseudonym, reason, nowMs),
      this.db.prepare(
        `UPDATE adaptive_pool_deployments SET state = 'reverted',
           reverted_by_key_id = ?3, reverted_pseudonym = ?4, revert_reason = ?5,
           reverted_at = ?6, updated_at = ?6
         WHERE project_id = ?1 AND pool = ?2 AND state = 'staged'
           AND NOT EXISTS (SELECT 1 FROM adaptive_pool_serving_deployments a
             WHERE a.project_id = ?1 AND a.pool = ?2 AND a.state = 'active')
           AND EXISTS (SELECT 1 FROM adaptive_pool_deployment_audit
             WHERE id = ?7 AND project_id = ?1 AND pool = ?2 AND action = 'reverted'
               AND run_id = adaptive_pool_deployments.run_id)`,
      ).bind(projectId, pool, actor.keyId, actor.pseudonym, reason, nowMs, auditId),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async activateDeployment(
    row: Omit<AdaptiveDeploymentRow, "revertedByKeyId" | "revertedPseudonym" | "revertReason" | "revertedAt" | "updatedAt" | "state"> & { updatedAt: number },
    audit: AdaptiveAuditWrite,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (
             SELECT 1 FROM adaptive_runs
             WHERE id = ?12 AND project_id = ?13 AND pool = 'all'
               AND state = 'eligible' AND decision = 'eligible'
           )
           AND NOT EXISTS (
             SELECT 1 FROM adaptive_deployments
             WHERE project_id = ?13 AND state = 'active'
           )
           AND NOT EXISTS (SELECT 1 FROM adaptive_audit_events WHERE id = ?1)`,
        )
        .bind(...auditValues(audit), row.runId, row.projectId),
      this.db
        .prepare(
          `INSERT INTO adaptive_deployments (
             id, project_id, run_id, state, source_policy_version, source_policy_hash,
             previous_policy_version, previous_policy_hash, activated_by_key_id,
             activated_pseudonym, activation_reason, activated_at, updated_at
           ) SELECT ?1,?2,?3,'active',?4,?5,?6,?7,?8,?9,?10,?11,?11
             WHERE EXISTS (
               SELECT 1 FROM adaptive_audit_events
               WHERE id = ?12 AND project_id = ?2
                 AND action = 'adaptive_activated' AND target_id = ?3
             )
           ON CONFLICT(project_id) DO UPDATE SET
             run_id = ?3, state = 'active', source_policy_version = ?4,
             source_policy_hash = ?5, previous_policy_version = ?6,
             previous_policy_hash = ?7, activated_by_key_id = ?8,
             activated_pseudonym = ?9, activation_reason = ?10, activated_at = ?11,
             reverted_by_key_id = NULL, reverted_pseudonym = NULL,
             revert_reason = NULL, reverted_at = NULL, updated_at = ?11
           WHERE adaptive_deployments.state <> 'active'`,
        )
        .bind(
          row.id,
          row.projectId,
          row.runId,
          row.sourcePolicyVersion,
          row.sourcePolicyHash,
          row.previousPolicyVersion,
          row.previousPolicyHash,
          row.activatedByKeyId,
          row.activatedPseudonym,
          row.activationReason,
          row.activatedAt,
          audit.id,
        ),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async revertDeployment(
    projectId: string,
    actor: { keyId: string | null; pseudonym: string },
    reason: string,
    audit: AdaptiveAuditWrite,
    nowMs: number,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (
             SELECT 1 FROM adaptive_deployments
             WHERE project_id = ?12 AND state = 'active'
           )
           AND NOT EXISTS (SELECT 1 FROM adaptive_audit_events WHERE id = ?1)`,
        )
        .bind(...auditValues(audit), projectId),
      this.db
        .prepare(
          `UPDATE adaptive_deployments SET
             state = 'reverted', reverted_by_key_id = ?2, reverted_pseudonym = ?3,
             revert_reason = ?4, reverted_at = ?5, updated_at = ?5
           WHERE project_id = ?1 AND state = 'active'
             AND EXISTS (SELECT 1 FROM adaptive_audit_events WHERE id = ?6)`,
        )
        .bind(projectId, actor.keyId, actor.pseudonym, reason, nowMs, audit.id),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async insertObservation(observation: AdaptiveObservationWrite): Promise<void> {
    await this.db
      .prepare(
         `INSERT INTO adaptive_observations (
           project_id, request_id, run_id, deployment_id, segment_key, cohort,
           policy_version, model_alias, task_class, success, error_code, duration_ms,
           total_microusd, cost_components, adaptive_split_key, created_at, pool
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)
         ON CONFLICT(project_id, request_id) DO NOTHING`,
      )
      .bind(
        observation.projectId,
        observation.requestId,
        observation.runId,
        observation.deploymentId,
        observation.segmentKey,
        observation.cohort,
        observation.policyVersion,
        observation.modelAlias,
        observation.taskClass,
        observation.success ? 1 : 0,
        observation.errorCode,
        observation.durationMs,
        observation.totalMicrousd,
        observation.costComponentsText,
        crypto.randomUUID(),
        observation.createdAt,
        observation.pool,
      )
      .run();
  }

  async insertPoolObservation(observation: AdaptivePoolObservationWrite): Promise<void> {
    await this.db.prepare(
      `INSERT INTO adaptive_pool_observations (
         project_id, request_id, pool, run_id, deployment_id, serving_deployment_id,
         segment_key, cohort, policy_version, model_alias, task_class, success,
         error_code, duration_ms, total_microusd, cost_components,
         adaptive_split_key, created_at
       ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)
       ON CONFLICT(project_id, request_id) DO NOTHING`,
    ).bind(
      observation.projectId, observation.requestId, observation.pool,
      observation.runId, observation.deploymentId, observation.servingDeploymentId,
      observation.segmentKey, observation.cohort, observation.policyVersion,
      observation.modelAlias, observation.taskClass, observation.success ? 1 : 0,
      observation.errorCode, observation.durationMs, observation.totalMicrousd,
      observation.costComponentsText, crypto.randomUUID(), observation.createdAt,
    ).run();
  }

  async observationForRequest(
    projectId: string,
    requestId: string,
  ): Promise<{ runId: string; cohort: RouterAdaptiveCohort; pool: ModelPool } | null> {
    const rows = await this.db
      .prepare(
        `SELECT a.run_id, a.cohort, a.pool FROM adaptive_observations a
         JOIN adaptive_runs r ON r.id = a.run_id AND r.project_id = a.project_id AND r.pool = 'all'
         WHERE a.project_id = ?1 AND a.request_id = ?2 AND a.pool = 'all'
         UNION ALL
         SELECT a.run_id, a.cohort, a.pool FROM adaptive_pool_observations a
         JOIN adaptive_runs r ON r.id = a.run_id AND r.project_id = a.project_id AND r.pool = a.pool
         JOIN adaptive_pool_serving_deployments s ON s.id = a.serving_deployment_id
           AND s.project_id = a.project_id AND s.pool = a.pool AND s.run_id = a.run_id
           AND s.deployment_id = a.deployment_id
         WHERE a.project_id = ?1 AND a.request_id = ?2 LIMIT 2`,
      )
      .bind(projectId, requestId)
      .all<{ run_id: string; cohort: string; pool: ModelPool }>();
    if (rows.results.length !== 1) return null;
    const row = rows.results[0];
    if (row === undefined) return null;
    return { runId: String(row.run_id), cohort: String(row.cohort) as RouterAdaptiveCohort, pool: row.pool };
  }

  async insertOutcome(outcome: AdaptiveOutcomeWrite): Promise<boolean> {
    const source = outcome.pool === "all" ? "adaptive_observations" : "adaptive_pool_observations";
    const epochJoin = outcome.pool === "all" ? "" :
      `JOIN adaptive_pool_serving_deployments s ON s.id = a.serving_deployment_id
         AND s.project_id = a.project_id AND s.pool = a.pool AND s.run_id = a.run_id
         AND s.deployment_id = a.deployment_id`;
    const row = await this.db
      .prepare(
        `INSERT INTO adaptive_outcomes (
           id, project_id, request_id, run_id, cohort, signal_type, reward,
           validator_version, idempotency_key, created_at, pool
         ) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           FROM ${source} a
           JOIN adaptive_runs r ON r.id = a.run_id AND r.project_id = a.project_id
           ${epochJoin}
           WHERE a.project_id = ?2 AND a.request_id = ?3 AND a.run_id = ?4
             AND a.cohort = ?5 AND a.pool = ?11 AND r.pool = ?11
         ON CONFLICT DO NOTHING RETURNING id`,
      )
      .bind(
        outcome.id,
        outcome.projectId,
        outcome.requestId,
        outcome.runId,
        outcome.cohort,
        outcome.signalType,
        outcome.reward,
        outcome.validatorVersion,
        outcome.idempotencyKey,
        outcome.createdAt,
        outcome.pool,
      )
      .first<{ id: string }>();
    return row !== null;
  }

  async outcomeForReplay(
    projectId: string,
    requestId: string,
    signalType: string,
  ): Promise<StoredAdaptiveOutcome | null> {
    const row = await this.db
      .prepare(
        `SELECT request_id, run_id, cohort, pool, signal_type, reward, validator_version
         FROM adaptive_outcomes
         WHERE project_id = ?1 AND request_id = ?2 AND signal_type = ?3 LIMIT 1`,
      )
      .bind(projectId, requestId, signalType)
      .first<Record<string, unknown>>();
    if (row === null) return null;
    return {
      requestId: String(row.request_id),
      pool: String(row.pool) as ModelPool,
      runId: String(row.run_id),
      cohort: String(row.cohort) as RouterAdaptiveCohort,
      signalType: String(row.signal_type),
      reward: Number(row.reward),
      validatorVersion: String(row.validator_version),
    };
  }

  async outcomeByIdempotencyKey(projectId: string, key: string): Promise<StoredAdaptiveOutcome | null> {
    const row = await this.db
      .prepare(
        `SELECT request_id, run_id, cohort, pool, signal_type, reward, validator_version
         FROM adaptive_outcomes
         WHERE project_id = ?1 AND idempotency_key = ?2 LIMIT 1`,
      )
      .bind(projectId, key)
      .first<Record<string, unknown>>();
    if (row === null) return null;
    return {
      requestId: String(row.request_id),
      pool: String(row.pool) as ModelPool,
      runId: String(row.run_id),
      cohort: String(row.cohort) as RouterAdaptiveCohort,
      signalType: String(row.signal_type),
      reward: Number(row.reward),
      validatorVersion: String(row.validator_version),
    };
  }

  async appendAudit(event: AdaptiveAuditWrite): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO adaptive_audit_events (${AUDIT_COLUMNS})
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(...auditValues(event))
      .run();
  }

  async listAudit(
    projectId: string,
    limit: number,
    before?: { createdAt: number; id: string },
  ): Promise<AdaptiveAuditRow[]> {
    const base = `SELECT id, actor_pseudonym, action, target_type, target_id,
                        before_hash, after_hash, reason, created_at
                 FROM adaptive_audit_events WHERE project_id = ?1`;
    const stmt =
      before === undefined
        ? this.db.prepare(`${base} ORDER BY created_at DESC, id DESC LIMIT ?2`).bind(projectId, limit)
        : this.db
            .prepare(
              `${base} AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))
               ORDER BY created_at DESC, id DESC LIMIT ?4`,
            )
            .bind(projectId, before.createdAt, before.id, limit);
    const result = await stmt.all<Record<string, unknown>>();
    return result.results.map((row) => ({
      id: String(row.id),
      actorPseudonym: String(row.actor_pseudonym),
      action: String(row.action) as AdaptiveAuditRow["action"],
      targetType: String(row.target_type) as AdaptiveAuditRow["targetType"],
      targetId: String(row.target_id),
      beforeHash: rowStrOrNull(row.before_hash),
      afterHash: rowStrOrNull(row.after_hash),
      reason: String(row.reason),
      createdAt: Number(row.created_at),
    }));
  }

  async completedExperimentIds(projectId: string, pool: ModelPool = "all"): Promise<string[]> {
    const result = await this.db
      .prepare(
        `SELECT id FROM experiments
         WHERE project_id = ?1 AND pool = ?2 AND state = 'completed' LIMIT 100`,
      )
      .bind(projectId, pool)
      .all<{ id: string }>();
    return result.results.map((row) => String(row.id));
  }

  /**
   * Bounded keyset pages of adaptive observations, converted to typed
   * learner samples. Cohort labels assigned at serve time are immutable
   * (holdout/safe => baseline arm; learned/explore => candidate arm).
   */
  async loadAdaptiveEvidence(
    derivationKey: string,
    projectId: string,
    holdoutBps: number,
    windowStart: number,
    nowMs: number,
    pool: ModelPool = "all",
  ): Promise<LearnerSample[]> {
    const samples: LearnerSample[] = [];
    const source = pool === "all" ? "adaptive_observations" : "adaptive_pool_observations";
    const epochJoin = pool === "all" ? "" :
      `JOIN adaptive_pool_serving_deployments s ON s.id = a.serving_deployment_id
         AND s.project_id = a.project_id AND s.pool = a.pool AND s.run_id = a.run_id
         AND s.deployment_id = a.deployment_id`;
    let afterCreatedAt = windowStart;
    let afterRequestId = "";
    for (let page = 0; page < this.maxPages; page += 1) {
      const result = await this.db
        .prepare(
          `SELECT a.request_id, a.segment_key, a.cohort, a.model_alias, a.success,
                  a.duration_ms, a.total_microusd, a.adaptive_split_key, a.created_at,
                  (SELECT AVG(o.reward) FROM adaptive_outcomes o
                    WHERE o.project_id = a.project_id AND o.request_id = a.request_id
                      AND o.run_id = a.run_id AND o.pool = a.pool AND o.created_at < ?4) AS reward
           FROM ${source} a
           JOIN adaptive_runs r ON r.id = a.run_id AND r.project_id = a.project_id AND r.pool = a.pool
           ${epochJoin}
           WHERE a.project_id = ?1
             AND a.pool = ?6
             AND (a.created_at > ?2 OR (a.created_at = ?2 AND a.request_id > ?3))
             AND a.created_at < ?4
           ORDER BY a.created_at ASC, a.request_id ASC LIMIT ?5`,
        )
        .bind(projectId, afterCreatedAt, afterRequestId, nowMs, this.pageLimit, pool)
        .all<Record<string, unknown>>();
      for (const row of result.results) {
        samples.push({
          requestId: String(row.request_id),
          segmentKey: rowStrOrNull(row.segment_key),
          alias: String(row.model_alias),
          isBaseline:
            String(row.cohort) === "holdout" || String(row.cohort) === "safe",
          success: Number(row.success) === 1,
          durationMs: Number(row.duration_ms),
          totalMicrousd: Number(row.total_microusd),
          reward: rowNumOrNull(row.reward),
          split: await splitForHoldoutBps(
            derivationKey,
            projectId,
            String(row.adaptive_split_key),
            holdoutBps,
            pool,
          ),
        });
      }
      if (result.results.length < this.pageLimit) break;
      const last = result.results[result.results.length - 1];
      if (last === undefined) break;
      afterCreatedAt = Number(last.created_at);
      afterRequestId = String(last.request_id);
    }
    return samples;
  }

  /**
   * Bounded pages of completed-experiment observations: the control arm is
   * the literal static baseline by construction; treatment rows carry the
   * served alias and the stored task class (task-family segment key).
   */
  async loadExperimentEvidence(
    derivationKey: string,
    projectId: string,
    holdoutBps: number,
    nowMs: number,
    maxSamples: number,
    pool: ModelPool = "all",
  ): Promise<LearnerSample[]> {
    const samples: LearnerSample[] = [];
    if (maxSamples <= 0) return samples;
    const experimentIds = await this.completedExperimentIds(projectId, pool);
    for (const experimentId of experimentIds) {
      let afterCreatedAt = -1;
      let afterRequestId = "";
      for (
        let page = 0;
        page < this.maxPages && samples.length < maxSamples;
        page += 1
      ) {
        const limit = Math.min(this.pageLimit, maxSamples - samples.length);
        const result = await this.db
          .prepare(
            `SELECT e.request_id, e.cohort, e.model_alias, e.task_class, e.success,
                    e.duration_ms, e.estimated_microusd, e.created_at,
                    CAST(e.rowid AS TEXT) AS adaptive_split_key,
                    (SELECT AVG(o.reward) FROM outcomes o
                      WHERE o.project_id = e.project_id AND o.request_id = e.request_id
                        AND o.experiment_id = e.experiment_id
                        AND o.created_at < ?4) AS reward
             FROM experiment_observations e
             WHERE e.experiment_id = ?1 AND e.pool = ?6
               AND (e.created_at > ?2 OR (e.created_at = ?2 AND e.request_id > ?3))
               AND e.created_at < ?4
             ORDER BY e.created_at ASC, e.request_id ASC LIMIT ?5`,
          )
          .bind(experimentId, afterCreatedAt, afterRequestId, nowMs, limit, pool)
          .all<Record<string, unknown>>();
        for (const row of result.results) {
          const isBaseline = String(row.cohort) === "control";
          const taskClass = String(row.task_class) === "" ? "unknown" : String(row.task_class);
          samples.push({
            requestId: String(row.request_id),
            segmentKey: isBaseline
              ? null
              : buildSegmentKey(taskFamilyComponents(taskClass as TaskClass)),
            alias: String(row.model_alias),
            isBaseline,
            success: Number(row.success) === 1,
            durationMs: Number(row.duration_ms),
            totalMicrousd: Number(row.estimated_microusd),
            reward: rowNumOrNull(row.reward),
            split: await splitForHoldoutBps(
              derivationKey,
              projectId,
              String(row.adaptive_split_key),
              holdoutBps,
              pool,
            ),
          });
        }
        if (result.results.length < limit) break;
        const last = result.results[result.results.length - 1];
        if (last === undefined) break;
        afterCreatedAt = Number(last.created_at);
        afterRequestId = String(last.request_id);
      }
      if (samples.length >= maxSamples) break;
    }
    return samples;
  }

  async driftArmStats(
    deploymentId: string,
    activatedAt: number,
    cohorts: readonly RouterAdaptiveCohort[],
    pool: ModelPool = "all",
  ): Promise<DriftArmStats> {
    const source = pool === "all" ? "adaptive_observations" : "adaptive_pool_observations";
    const deploymentColumn = pool === "all" ? "a.deployment_id" : "a.serving_deployment_id";
    const epochJoin = pool === "all" ? "" :
      `JOIN adaptive_pool_serving_deployments s ON s.id = a.serving_deployment_id
         AND s.project_id = a.project_id AND s.pool = a.pool AND s.run_id = a.run_id
         AND s.deployment_id = a.deployment_id`;
    const placeholders = cohorts.map((_, index) => `?${index + 4}`).join(",");
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successes,
                SUM(a.total_microusd) AS total_cost,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM adaptive_outcomes o
                  WHERE o.project_id = a.project_id AND o.request_id = a.request_id
                    AND o.run_id = a.run_id AND o.pool = a.pool) THEN 1 ELSE 0 END) AS labeled_n,
                AVG((SELECT AVG(o.reward) FROM adaptive_outcomes o
                  WHERE o.project_id = a.project_id AND o.request_id = a.request_id
                    AND o.run_id = a.run_id AND o.pool = a.pool)) AS mean_reward
         FROM ${source} a
         JOIN adaptive_runs r ON r.id = a.run_id AND r.project_id = a.project_id AND r.pool = a.pool
         ${epochJoin}
         WHERE ${deploymentColumn} = ?1 AND a.created_at >= ?2 AND a.pool = ?3 AND a.cohort IN (${placeholders})`,
      )
      .bind(deploymentId, activatedAt, pool, ...cohorts)
      .first<{ n: number; successes: number | null; total_cost: number | null; labeled_n: number | null; mean_reward: number | null }>();
    const n = Number(row?.n ?? 0);
    const successes = Number(row?.successes ?? 0);
    if (n === 0) return { n: 0, successes: 0, errorRate: 0, p95DurationMs: null,
      costPerSuccessMicrousd: null, labeledN: 0, meanReward: null };
    const offset = Math.max(0, Math.ceil(0.95 * n) - 1);
    const offsetParameter = cohorts.length + 4;
    const p95 = await this.db
      .prepare(
        `SELECT a.duration_ms FROM ${source} a
         JOIN adaptive_runs r ON r.id = a.run_id AND r.project_id = a.project_id AND r.pool = a.pool
         ${epochJoin}
         WHERE ${deploymentColumn} = ?1 AND a.created_at >= ?2 AND a.pool = ?3 AND a.cohort IN (${placeholders})
         ORDER BY a.duration_ms ASC LIMIT 1 OFFSET ?${offsetParameter}`,
      )
      .bind(deploymentId, activatedAt, pool, ...cohorts, offset)
      .first<{ duration_ms: number }>();
    return {
      n,
      successes,
      errorRate: (n - successes) / n,
      p95DurationMs: p95 === null ? null : Number(p95.duration_ms),
      costPerSuccessMicrousd: successes === 0 ? null : Number(row?.total_cost ?? 0) / successes,
      labeledN: Number(row?.labeled_n ?? 0),
      meanReward: row?.mean_reward === null || row?.mean_reward === undefined ? null : Number(row.mean_reward),
    };
  }

  async listActiveDeploymentPage(
    limit: number,
    after?: { projectId: string; id: string },
  ): Promise<Array<{ id: string; projectId: string; activatedAt: number }>> {
    const result = await this.db
      .prepare(
        `SELECT id, project_id, activated_at FROM adaptive_deployments
         WHERE state = 'active'
           AND (?2 IS NULL OR project_id > ?2 OR (project_id = ?2 AND id > ?3))
         ORDER BY project_id ASC, id ASC LIMIT ?1`,
      )
      .bind(limit, after?.projectId ?? null, after?.id ?? "")
      .all<{ id: string; project_id: string; activated_at: number }>();
    return result.results.map((row) => ({
      id: String(row.id),
      projectId: String(row.project_id),
      activatedAt: Number(row.activated_at),
    }));
  }

  async listActivePoolServingPage(
    limit: number, after?: { projectId: string; pool: Exclude<ModelPool, "all">; id: string },
  ): Promise<Array<AdaptivePoolServingRow>> {
    const result = await this.db.prepare(
      `SELECT id, project_id, pool, run_id, deployment_id, activated_at
       FROM adaptive_pool_serving_deployments WHERE state = 'active'
         AND (?2 IS NULL OR project_id > ?2 OR
           (project_id = ?2 AND (pool > ?3 OR (pool = ?3 AND id > ?4))))
       ORDER BY project_id ASC, pool ASC, id ASC LIMIT ?1`,
    ).bind(limit, after?.projectId ?? null, after?.pool ?? "", after?.id ?? "")
      .all<Record<string, unknown>>();
    return result.results.map((row) => ({
      id: String(row.id), projectId: String(row.project_id),
      pool: String(row.pool) as Exclude<ModelPool, "all">,
      runId: String(row.run_id), deploymentId: String(row.deployment_id),
      activatedAt: Number(row.activated_at),
    }));
  }

  async deleteOlderThan(projectId: string, cutoffMs: number): Promise<number> {
    const [observations, poolObservations, outcomes] = await this.db.batch([
      this.db
        .prepare(`DELETE FROM adaptive_observations WHERE project_id = ?1 AND created_at < ?2`)
        .bind(projectId, cutoffMs),
      this.db
        .prepare(`DELETE FROM adaptive_pool_observations WHERE project_id = ?1 AND created_at < ?2`)
        .bind(projectId, cutoffMs),
      this.db
        .prepare(`DELETE FROM adaptive_outcomes WHERE project_id = ?1 AND created_at < ?2`)
        .bind(projectId, cutoffMs),
    ]);
    return Number(observations.meta.changes ?? 0) + Number(poolObservations.meta.changes ?? 0) + Number(outcomes.meta.changes ?? 0);
  }

  async listRetentionPolicies(
    limit: number,
    afterProjectId?: string,
  ): Promise<Array<{ projectId: string; retentionDays: number }>> {
    const result = await this.db
      .prepare(
        `SELECT project_id, retention_days FROM adaptive_config
         WHERE (?2 IS NULL OR project_id > ?2)
         ORDER BY project_id ASC LIMIT ?1`,
      )
      .bind(limit, afterProjectId ?? null)
      .all<{ project_id: string; retention_days: number }>();
    return result.results.map((row) => ({
      projectId: String(row.project_id),
      retentionDays: Number(row.retention_days),
    }));
  }

  async acceptedPolicyHead(
    projectId: string,
  ): Promise<{ version: string; docHash: string; documentText: string } | null> {
    const row = await this.db
      .prepare(
        `SELECT version, doc_hash, document FROM policies
         WHERE project_id = ?1 AND status = 'accepted'
         ORDER BY accepted_at DESC, created_at DESC LIMIT 1`,
      )
      .bind(projectId)
      .first<{ version: string; doc_hash: string; document: string }>();
    if (row === null) return null;
    return { version: String(row.version), docHash: String(row.doc_hash), documentText: String(row.document) };
  }

  async projectAllowlist(projectId: string): Promise<readonly string[]> {
    const row = await this.db
      .prepare(`SELECT allowed_models FROM projects WHERE id = ?1 LIMIT 1`)
      .bind(projectId)
      .first<{ allowed_models: string }>();
    if (row === null) return [];
    try {
      const parsed: unknown = JSON.parse(String(row.allowed_models));
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
    } catch {
      return [];
    }
  }

  async listEnabledProjectIds(limit: number, afterProjectId?: string): Promise<string[]> {
    const result = await this.db
      .prepare(
        `SELECT project_id FROM adaptive_config
         WHERE enabled = 1 AND (?2 IS NULL OR project_id > ?2)
         ORDER BY project_id ASC LIMIT ?1`,
      )
      .bind(limit, afterProjectId ?? null)
      .all<{ project_id: string }>();
    return result.results.map((row) => String(row.project_id));
  }

  async experimentById(
    projectId: string,
    experimentId: string,
  ): Promise<{ id: string; projectId: string; pool: ModelPool; state: string } | null> {
    const row = await this.db
      .prepare(
        `SELECT id, project_id, pool, state FROM experiments WHERE id = ?1 AND project_id = ?2 LIMIT 1`,
      )
      .bind(experimentId, projectId)
      .first<Record<string, unknown>>();
    if (row === null) return null;
    return { id: String(row.id), projectId: String(row.project_id), pool: String(row.pool) as ModelPool, state: String(row.state) };
  }

  async experimentTreatmentAliasCount(experimentId: string, alias: string, pool: ModelPool = "all"): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM experiment_observations
         WHERE experiment_id = ?1 AND cohort = 'treatment' AND model_alias = ?2 AND pool = ?3`,
      )
      .bind(experimentId, alias, pool)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  async experimentCohortAliasCounts(
    experimentId: string,
    alias: string,
    pool: ModelPool = "all",
  ): Promise<{ treatment: number; control: number }> {
    const row = await this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN cohort = 'treatment' AND model_alias = ?2 THEN 1 ELSE 0 END) AS treatment,
           SUM(CASE WHEN cohort = 'control' THEN 1 ELSE 0 END) AS control
         FROM experiment_observations WHERE experiment_id = ?1 AND pool = ?3`,
      )
      .bind(experimentId, alias, pool)
      .first<{ treatment: number | null; control: number | null }>();
    return { treatment: Number(row?.treatment ?? 0), control: Number(row?.control ?? 0) };
  }

  async shadowEvidence(
    projectId: string,
    alias: string,
  ): Promise<{ n: number; valid: number; meanLatencyMs: number; meanMicrousd: number }> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                SUM(CASE WHEN shadow_valid = 1 THEN 1 ELSE 0 END) AS valid,
                AVG(shadow_latency_ms) AS mean_latency,
                AVG(estimated_microusd) AS mean_cost
         FROM evaluations WHERE project_id = ?1 AND shadow_alias = ?2`,
      )
      .bind(projectId, alias)
      .first<Record<string, unknown>>();
    if (row === null) return { n: 0, valid: 0, meanLatencyMs: 0, meanMicrousd: 0 };
    return {
      n: Number(row.n ?? 0),
      valid: Number(row.valid ?? 0),
      meanLatencyMs: Math.round(Number(row.mean_latency ?? 0)),
      meanMicrousd: Math.round(Number(row.mean_cost ?? 0)),
    };
  }
}

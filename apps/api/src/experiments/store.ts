/**
 * D1 authority for Stage-4 experiments, cohort observations, structured
 * outcomes, and the append-only audit log (ADR-0010 D1/D3/D5).
 *
 * State transitions are conditional UPDATEs paired with an EXISTS-guarded
 * audit append inside ONE D1 `batch()` — the documented transactional
 * contract (statements commit or roll back together) — so a transition
 * can never commit without its audit row, and concurrent evaluations are
 * idempotent (only the first batch changes state).
 * Source: https://developers.cloudflare.com/d1/worker-api/d1-database/
 */
import type { ModelPool, RouterExperimentCohort } from "@ai-smart-router/shared";
import type {
  AuditAction,
  AuditEventRow,
  AuditEventWrite,
  ExperimentRecord,
  ExperimentTerminalState,
  ExperimentObservationWrite,
  OutcomeWrite,
  StoredOutcome,
} from "./types";

const EXPERIMENT_COLUMNS = `id, project_id, pool, name, state, scope, control_selector,
       treatment_policy_version, treatment_policy_hash, allocation_bps,
       guardrails, created_by_key_id, created_at, started_at, stopped_at,
       stopped_reason, updated_at`;

export interface CohortCounts {
  cohort: RouterExperimentCohort;
  n: number;
  errors: number;
  spendMicrousd: number;
}

export interface CohortRewardStats {
  cohort: RouterExperimentCohort;
  n: number;
  meanReward: number;
}

export interface RunningExperimentRef {
  id: string;
  createdAt: number;
}

export interface ExperimentStore {
  findRunning(projectId: string, pool?: ModelPool): Promise<ExperimentRecord | null>;
  find(experimentId: string): Promise<ExperimentRecord | null>;
  list(projectId: string, limit: number): Promise<ExperimentRecord[]>;
  /** Insert a draft experiment with its audit row in one transaction. */
  create(record: ExperimentRecord, audit: AuditEventWrite): Promise<void>;
  /** draft -> running with audit in one transaction; false on race/stale. */
  start(audit: AuditEventWrite, nowMs: number): Promise<boolean>;
  /** running -> terminal with audit in one transaction; false on race. */
  stop(outcome: ExperimentTerminalState, audit: AuditEventWrite, nowMs: number): Promise<boolean>;
  insertObservation(observation: ExperimentObservationWrite): Promise<void>;
  observationForRequest(
    projectId: string,
    requestId: string,
  ): Promise<{ experimentId: string; cohort: RouterExperimentCohort } | null>;
  cohortCounts(experimentId: string): Promise<CohortCounts[]>;
  /** Nearest-rank p95 duration for a cohort, or null with no observations. */
  p95DurationMs(experimentId: string, cohort: RouterExperimentCohort): Promise<number | null>;
  rewardStats(experimentId: string): Promise<CohortRewardStats[]>;
  /** Idempotent outcome insert; false when a conflicting row exists. */
  insertOutcome(outcome: OutcomeWrite): Promise<boolean>;
  outcomeForReplay(
    projectId: string,
    requestId: string,
    signalType: string,
  ): Promise<StoredOutcome | null>;
  outcomeByIdempotencyKey(projectId: string, key: string): Promise<StoredOutcome | null>;
  appendAudit(event: AuditEventWrite): Promise<void>;
  listAudit(projectId: string, limit: number, beforeMs?: number): Promise<AuditEventRow[]>;
  /** Internal keyset page for the sweep, oldest first. */
  listRunningPage(
    limit: number,
    after?: RunningExperimentRef,
  ): Promise<RunningExperimentRef[]>;
}

function rowStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function rowStrOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function rowToExperiment(row: Record<string, unknown>): ExperimentRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    pool: String(row.pool) as ModelPool,
    name: String(row.name),
    state: String(row.state) as ExperimentRecord["state"],
    scope: String(row.scope) as ExperimentRecord["scope"],
    controlSelector: String(row.control_selector) as ExperimentRecord["controlSelector"],
    treatmentPolicyVersion: String(row.treatment_policy_version),
    treatmentPolicyHash: String(row.treatment_policy_hash),
    allocationBps: Number(row.allocation_bps),
    guardrailsText: String(row.guardrails),
    createdByKeyId: rowStrOrNull(row.created_by_key_id),
    createdAt: Number(row.created_at),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    stoppedAt: row.stopped_at === null ? null : Number(row.stopped_at),
    stoppedReason: rowStrOrNull(row.stopped_reason),
    updatedAt: Number(row.updated_at),
  };
}

function auditValues(event: AuditEventWrite): unknown[] {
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

const AUDIT_COLUMNS = `id, project_id, actor_key_id, actor_pseudonym, action,
  target_type, target_id, before_hash, after_hash, reason, created_at`;

export class D1ExperimentStore implements ExperimentStore {
  constructor(private readonly db: D1Database) {}

  async findRunning(projectId: string, pool: ModelPool = "all"): Promise<ExperimentRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT ${EXPERIMENT_COLUMNS} FROM experiments
         WHERE project_id = ?1 AND pool = ?2 AND state = 'running' LIMIT 1`,
      )
      .bind(projectId, pool)
      .first<Record<string, unknown>>();
    return row === null ? null : rowToExperiment(row);
  }

  async find(experimentId: string): Promise<ExperimentRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${EXPERIMENT_COLUMNS} FROM experiments WHERE id = ?1 LIMIT 1`)
      .bind(experimentId)
      .first<Record<string, unknown>>();
    return row === null ? null : rowToExperiment(row);
  }

  async list(projectId: string, limit: number): Promise<ExperimentRecord[]> {
    const result = await this.db
      .prepare(
        `SELECT ${EXPERIMENT_COLUMNS} FROM experiments
         WHERE project_id = ?1 ORDER BY created_at DESC LIMIT ?2`,
      )
      .bind(projectId, limit)
      .all<Record<string, unknown>>();
    return result.results.map(rowToExperiment);
  }

  async create(record: ExperimentRecord, audit: AuditEventWrite): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO experiments (
             id, project_id, pool, name, state, scope, control_selector,
             treatment_policy_version, treatment_policy_hash, allocation_bps,
             guardrails, created_by_key_id, created_at, updated_at
           ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?13)`,
        )
        .bind(
          record.id,
          record.projectId,
          record.pool,
          record.name,
          record.state,
          record.scope,
          record.controlSelector,
          record.treatmentPolicyVersion,
          record.treatmentPolicyHash,
          record.allocationBps,
          record.guardrailsText,
          record.createdByKeyId,
          record.createdAt,
        ),
      this.db
        .prepare(
          `INSERT INTO audit_events (${AUDIT_COLUMNS})
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`,
        )
        .bind(...auditValues(audit)),
    ]);
  }

  async start(audit: AuditEventWrite, nowMs: number): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (
             SELECT 1 FROM experiments
             WHERE id = ?12 AND project_id = ?13 AND state = 'draft'
               AND NOT EXISTS (
                 SELECT 1 FROM experiments
                 WHERE project_id = ?13 AND state = 'running'
               )
           )`,
        )
        .bind(...auditValues(audit), audit.targetId, audit.projectId),
      this.db
        .prepare(
          `UPDATE experiments SET state = 'running', started_at = ?2, updated_at = ?2
           WHERE id = ?1 AND project_id = ?3 AND state = 'draft'
             AND NOT EXISTS (
               SELECT 1 FROM experiments
               WHERE project_id = ?3 AND state = 'running'
             )`,
        )
        .bind(audit.targetId, nowMs, audit.projectId),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async stop(
    outcome: ExperimentTerminalState,
    audit: AuditEventWrite,
    nowMs: number,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO audit_events (${AUDIT_COLUMNS})
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (SELECT 1 FROM experiments WHERE id = ?12 AND state = 'running')`,
        )
        .bind(...auditValues(audit), audit.targetId),
      this.db
        .prepare(
          `UPDATE experiments SET state = ?2, stopped_at = ?3, stopped_reason = ?4, updated_at = ?3
           WHERE id = ?1 AND state = 'running'`,
        )
        .bind(audit.targetId, outcome, nowMs, audit.reason.slice(0, 280)),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async insertObservation(observation: ExperimentObservationWrite): Promise<void> {
    await this.db
      .prepare(
         `INSERT INTO experiment_observations (
           experiment_id, request_id, project_id, pool, cohort, policy_version,
           model_alias, task_class, success, error_code, duration_ms,
           estimated_microusd, created_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
         ON CONFLICT (experiment_id, request_id) DO NOTHING`,
      )
      .bind(
        observation.experimentId,
        observation.requestId,
        observation.projectId,
        observation.pool,
        observation.cohort,
        observation.policyVersion,
        observation.modelAlias,
        observation.taskClass,
        observation.success ? 1 : 0,
        observation.errorCode,
        observation.durationMs,
        observation.estimatedMicrousd,
        observation.createdAt,
      )
      .run();
  }

  async observationForRequest(
    projectId: string,
    requestId: string,
  ): Promise<{ experimentId: string; cohort: RouterExperimentCohort } | null> {
    const row = await this.db
      .prepare(
         `SELECT experiment_id, cohort FROM experiment_observations
         WHERE project_id = ?1 AND request_id = ?2
         ORDER BY created_at DESC, experiment_id DESC LIMIT 1`,
      )
      .bind(projectId, requestId)
      .first<{ experiment_id: string; cohort: string }>();
    if (row === null) return null;
    return {
      experimentId: String(row.experiment_id),
      cohort: String(row.cohort) as RouterExperimentCohort,
    };
  }

  async cohortCounts(experimentId: string): Promise<CohortCounts[]> {
    const result = await this.db
      .prepare(
        `SELECT cohort,
                COUNT(*) AS n,
                SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS errors,
                SUM(estimated_microusd) AS spend_microusd
         FROM experiment_observations WHERE experiment_id = ?1 GROUP BY cohort`,
      )
      .bind(experimentId)
      .all<Record<string, unknown>>();
    return result.results.map((row) => ({
      cohort: String(row.cohort) as RouterExperimentCohort,
      n: Number(row.n ?? 0),
      errors: Number(row.errors ?? 0),
      spendMicrousd: Number(row.spend_microusd ?? 0),
    }));
  }

  async p95DurationMs(
    experimentId: string,
    cohort: RouterExperimentCohort,
  ): Promise<number | null> {
    const counts = await this.cohortCounts(experimentId);
    const n = counts.find((row) => row.cohort === cohort)?.n ?? 0;
    if (n === 0) return null;
    const offset = Math.max(0, Math.ceil(0.95 * n) - 1);
    const row = await this.db
      .prepare(
        `SELECT duration_ms FROM experiment_observations
         WHERE experiment_id = ?1 AND cohort = ?2
         ORDER BY duration_ms ASC LIMIT 1 OFFSET ?3`,
      )
      .bind(experimentId, cohort, offset)
      .first<{ duration_ms: number }>();
    return row === null ? null : Number(row.duration_ms);
  }

  async rewardStats(experimentId: string): Promise<CohortRewardStats[]> {
    const result = await this.db
      .prepare(
        `SELECT cohort, COUNT(*) AS n, AVG(reward) AS mean_reward
         FROM outcomes WHERE experiment_id = ?1 GROUP BY cohort`,
      )
      .bind(experimentId)
      .all<Record<string, unknown>>();
    return result.results.map((row) => ({
      cohort: String(row.cohort) as RouterExperimentCohort,
      n: Number(row.n ?? 0),
      meanReward: Number(row.mean_reward ?? 0),
    }));
  }

  async insertOutcome(outcome: OutcomeWrite): Promise<boolean> {
    const row = await this.db
      .prepare(
        `INSERT INTO outcomes (
           id, project_id, request_id, experiment_id, cohort, signal_type,
           reward, validator_version, idempotency_key, created_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
         ON CONFLICT DO NOTHING RETURNING id`,
      )
      .bind(
        outcome.id,
        outcome.projectId,
        outcome.requestId,
        outcome.experimentId,
        outcome.cohort,
        outcome.signalType,
        outcome.reward,
        outcome.validatorVersion,
        outcome.idempotencyKey,
        outcome.createdAt,
      )
      .first<{ id: string }>();
    return row !== null;
  }

  async outcomeForReplay(
    projectId: string,
    requestId: string,
    signalType: string,
  ): Promise<StoredOutcome | null> {
    const row = await this.db
      .prepare(
        `SELECT request_id, signal_type, reward, validator_version FROM outcomes
         WHERE project_id = ?1 AND request_id = ?2 AND signal_type = ?3 LIMIT 1`,
      )
      .bind(projectId, requestId, signalType)
      .first<{ request_id: string; signal_type: string; reward: number; validator_version: string }>();
    if (row === null) return null;
    return {
      requestId: String(row.request_id),
      signalType: String(row.signal_type),
      reward: Number(row.reward),
      validatorVersion: String(row.validator_version),
    };
  }

  async outcomeByIdempotencyKey(projectId: string, key: string): Promise<StoredOutcome | null> {
    const row = await this.db
      .prepare(
        `SELECT request_id, signal_type, reward, validator_version FROM outcomes
         WHERE project_id = ?1 AND idempotency_key = ?2 LIMIT 1`,
      )
      .bind(projectId, key)
      .first<{ request_id: string; signal_type: string; reward: number; validator_version: string }>();
    if (row === null) return null;
    return {
      requestId: String(row.request_id),
      signalType: String(row.signal_type),
      reward: Number(row.reward),
      validatorVersion: String(row.validator_version),
    };
  }

  async appendAudit(event: AuditEventWrite): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO audit_events (${AUDIT_COLUMNS})
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`,
      )
      .bind(...auditValues(event))
      .run();
  }

  async listAudit(projectId: string, limit: number, beforeMs?: number): Promise<AuditEventRow[]> {
    const base = `SELECT id, actor_pseudonym, action, target_type, target_id,
                         before_hash, after_hash, reason, created_at
                  FROM audit_events WHERE project_id = ?1`;
    const order = " ORDER BY created_at DESC LIMIT ?2";
    const stmt =
      beforeMs === undefined
        ? this.db.prepare(base + order).bind(projectId, limit)
        : this.db
            .prepare(`${base} AND created_at < ?2 ORDER BY created_at DESC LIMIT ?3`)
            .bind(projectId, beforeMs, limit);
    const result = await stmt.all<Record<string, unknown>>();
    return result.results.map((row) => ({
      id: String(row.id),
      actorPseudonym: String(row.actor_pseudonym),
      action: String(row.action) as AuditAction,
      targetType: String(row.target_type) as "policy" | "experiment",
      targetId: String(row.target_id),
      beforeHash: rowStrOrNull(row.before_hash),
      afterHash: rowStrOrNull(row.after_hash),
      reason: rowStr(row.reason),
      createdAt: Number(row.created_at),
    }));
  }

  async listRunningPage(
    limit: number,
    after?: RunningExperimentRef,
  ): Promise<RunningExperimentRef[]> {
    const result = await this.db
      .prepare(
        `SELECT id, created_at FROM experiments
         WHERE state = 'running'
           AND (?2 IS NULL OR created_at > ?2 OR (created_at = ?2 AND id > ?3))
         ORDER BY created_at ASC, id ASC LIMIT ?1`,
      )
      .bind(limit, after?.createdAt ?? null, after?.id ?? "")
      .all<{ id: string; created_at: number }>();
    return result.results.map((row) => ({ id: String(row.id), createdAt: Number(row.created_at) }));
  }
}

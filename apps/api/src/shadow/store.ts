/** D1 authority for Stage-3 shadow claims, caps, evaluations, and retention. */
import { parseShadowProjectConfig, type ShadowProjectConfig, type ShadowQueueMessage } from "./types";

export type ShadowJobState =
  | "started"
  | "completed"
  | "failed"
  | "skipped_cap"
  | "skipped_config"
  | "skipped_policy"
  | "abandoned";

export interface ShadowConsumerProject {
  id: string;
  environment: string;
  allowedModels: readonly string[];
  shadow: ShadowProjectConfig;
}

export interface ShadowEvaluationWrite {
  jobId: string;
  projectId: string;
  requestId: string;
  taskClass: string;
  primaryAlias: string;
  shadowAlias: string;
  policyVersion: string;
  catalogVersion: string;
  validatorVersion: string;
  primaryValid: boolean | null;
  shadowValid: boolean | null;
  shadowLatencyMs: number | null;
  providerStatus: number | null;
  failureCode: string | null;
  estimatedMicrousd: number;
  primaryEstimatedMicrousd: number;
  actualMicrousd: number | null;
  primaryCacheStatus: string;
  shadowCacheStatus: string;
  contentCaptured: boolean;
  /** UTC reservation day fixed at claim time. */
  spendDay: string;
  createdAt: number;
}

export type ShadowEvaluationRow = ShadowEvaluationWrite;

export interface ExpiredCapture {
  jobId: string;
  r2Key: string;
}

export interface ShadowStore {
  getProject(projectId: string): Promise<ShadowConsumerProject | null>;
  recordSkip(message: ShadowQueueMessage, state: "skipped_cap" | "skipped_config" | "skipped_policy", code: string, attempt: number, nowMs: number): Promise<void>;
  claim(message: ShadowQueueMessage, attempt: number, nowMs: number): Promise<boolean>;
  reserveDaily(projectId: string, day: string, amountMicrousd: number, dailyCapMicrousd: number, nowMs: number): Promise<boolean>;
  finish(state: "completed" | "failed", evaluation: ShadowEvaluationWrite, nowMs: number): Promise<void>;
  attachCapture(jobId: string, r2Key: string, encryptionVersion: number, expiresAtMs: number, nowMs: number): Promise<void>;
  listEvaluations(projectId: string, shadowAlias: string, sinceMs: number): Promise<ShadowEvaluationRow[]>;
  expiredCaptures(nowMs: number, limit: number): Promise<ExpiredCapture[]>;
  clearCapture(jobId: string, nowMs: number): Promise<void>;
  markAbandoned(cutoffMs: number, nowMs: number): Promise<number>;
}

function parseAllowedModels(raw: unknown): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : "[]");
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function boolInt(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class D1ShadowStore implements ShadowStore {
  constructor(private readonly db: D1Database) {}

  async getProject(projectId: string): Promise<ShadowConsumerProject | null> {
    const row = await this.db.prepare(
      `SELECT id, environment, allowed_models, shadow_enabled, shadow_target_alias,
              shadow_sample_bps, shadow_per_request_cap_microusd,
              shadow_daily_cap_microusd, shadow_capture_content, shadow_retention_days
       FROM projects WHERE id = ?1 AND status = 'active' LIMIT 1`,
    ).bind(projectId).first<Record<string, unknown>>();
    if (row === null) return null;
    return {
      id: String(row.id),
      environment: String(row.environment),
      allowedModels: parseAllowedModels(row.allowed_models),
      shadow: parseShadowProjectConfig(row),
    };
  }

  async recordSkip(
    message: ShadowQueueMessage,
    state: "skipped_cap" | "skipped_config" | "skipped_policy",
    code: string,
    attempt: number,
    nowMs: number,
  ): Promise<void> {
    if (state === "skipped_cap") {
      await this.db.prepare(
        `UPDATE shadow_jobs SET state=?1, error_code=?2, finished_at=?3, updated_at=?3
         WHERE id=?4 AND state='started'`,
      ).bind(state, code, nowMs, message.job_id).run();
      return;
    }
    await this.db.prepare(
      `INSERT INTO shadow_jobs (
         id, project_id, request_id, policy_version, catalog_version,
         primary_alias, shadow_alias, task_class, risk_class, state,
         estimated_microusd, primary_estimated_microusd, primary_cache_status,
         shadow_cache_status, error_code, delivery_attempt, spend_day, started_at, finished_at, updated_at
       ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'skip',?14,?15,?16,?17,?17,?17)
       ON CONFLICT DO NOTHING`,
    ).bind(
      message.job_id,
      message.project_id,
      message.request_id,
      message.policy_version,
      message.catalog_version,
      message.primary_alias,
      message.shadow_alias,
      message.task_class,
      message.risk_class,
      state,
      message.estimated_microusd,
      message.primary_estimated_microusd,
      message.primary_cache_status,
      code,
      attempt,
      utcDay(nowMs),
      nowMs,
    ).run();
  }

  async claim(message: ShadowQueueMessage, attempt: number, nowMs: number): Promise<boolean> {
    const row = await this.db.prepare(
      `INSERT INTO shadow_jobs (
         id, project_id, request_id, policy_version, catalog_version,
         primary_alias, shadow_alias, task_class, risk_class, state,
         estimated_microusd, primary_estimated_microusd, primary_cache_status,
         shadow_cache_status, delivery_attempt, spend_day, started_at, updated_at
       ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'started',?10,?11,?12,'skip',?13,?14,?15,?15)
       ON CONFLICT DO NOTHING RETURNING id`,
    ).bind(
      message.job_id,
      message.project_id,
      message.request_id,
      message.policy_version,
      message.catalog_version,
      message.primary_alias,
      message.shadow_alias,
      message.task_class,
      message.risk_class,
      message.estimated_microusd,
      message.primary_estimated_microusd,
      message.primary_cache_status,
      attempt,
      utcDay(nowMs),
      nowMs,
    ).first<{ id: string }>();
    return row !== null;
  }

  async reserveDaily(
    projectId: string,
    day: string,
    amountMicrousd: number,
    dailyCapMicrousd: number,
    nowMs: number,
  ): Promise<boolean> {
    if (amountMicrousd > dailyCapMicrousd) return false;
    const row = await this.db.prepare(
      `INSERT INTO shadow_usage (
         project_id, day, reserved_microusd, actual_microusd, updated_at
       ) VALUES (?1,?2,?3,0,?4)
       ON CONFLICT(project_id, day) DO UPDATE SET
         reserved_microusd = shadow_usage.reserved_microusd + excluded.reserved_microusd,
         updated_at = excluded.updated_at
       WHERE shadow_usage.reserved_microusd + excluded.reserved_microusd <= ?5
       RETURNING reserved_microusd`,
    ).bind(projectId, day, amountMicrousd, nowMs, dailyCapMicrousd)
      .first<{ reserved_microusd: number }>();
    return row !== null;
  }

  async finish(
    state: "completed" | "failed",
    evaluation: ShadowEvaluationWrite,
    nowMs: number,
  ): Promise<void> {
    const actual = evaluation.actualMicrousd ?? 0;
    await this.db.batch([
      this.db.prepare(
        `UPDATE shadow_jobs SET state=?1, actual_microusd=?2, provider_status=?3,
           error_code=?4, finished_at=?5, updated_at=?5 WHERE id=?6 AND state='started'`,
      ).bind(
        state,
        evaluation.actualMicrousd,
        evaluation.providerStatus,
        evaluation.failureCode,
        nowMs,
        evaluation.jobId,
      ),
      this.db.prepare(
        `INSERT INTO evaluations (
           id, shadow_job_id, project_id, request_id, task_class,
           primary_alias, shadow_alias, policy_version, catalog_version,
           validator_version, primary_valid, shadow_valid, shadow_latency_ms,
           provider_status, failure_code, estimated_microusd, primary_estimated_microusd,
           actual_microusd, primary_cache_status, shadow_cache_status, content_captured, created_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)
         ON CONFLICT(shadow_job_id) DO NOTHING`,
      ).bind(
        `eval_${evaluation.jobId}`,
        evaluation.jobId,
        evaluation.projectId,
        evaluation.requestId,
        evaluation.taskClass,
        evaluation.primaryAlias,
        evaluation.shadowAlias,
        evaluation.policyVersion,
        evaluation.catalogVersion,
        evaluation.validatorVersion,
        boolInt(evaluation.primaryValid),
        boolInt(evaluation.shadowValid),
        evaluation.shadowLatencyMs,
        evaluation.providerStatus,
        evaluation.failureCode,
        evaluation.estimatedMicrousd,
        evaluation.primaryEstimatedMicrousd,
        evaluation.actualMicrousd,
        evaluation.primaryCacheStatus,
        evaluation.shadowCacheStatus,
        evaluation.contentCaptured ? 1 : 0,
        evaluation.createdAt,
      ),
      this.db.prepare(
        `UPDATE shadow_usage SET actual_microusd = actual_microusd + ?1,
           updated_at=?2 WHERE project_id=?3 AND day=?4`,
      ).bind(actual, nowMs, evaluation.projectId, evaluation.spendDay),
    ]);
  }

  async attachCapture(
    jobId: string,
    r2Key: string,
    encryptionVersion: number,
    expiresAtMs: number,
    nowMs: number,
  ): Promise<void> {
    await this.db.batch([
      this.db.prepare(
        `UPDATE shadow_jobs SET content_r2_key=?1, content_encryption_version=?2,
           capture_expires_at=?3, updated_at=?4 WHERE id=?5 AND state IN ('completed','failed')`,
      ).bind(r2Key, encryptionVersion, expiresAtMs, nowMs, jobId),
      this.db.prepare(
        `UPDATE evaluations SET content_captured=1 WHERE shadow_job_id=?1`,
      ).bind(jobId),
    ]);
  }

  async listEvaluations(projectId: string, shadowAlias: string, sinceMs: number): Promise<ShadowEvaluationRow[]> {
    const result = await this.db.prepare(
      `SELECT shadow_job_id, project_id, request_id, task_class, primary_alias,
              shadow_alias, policy_version, catalog_version, validator_version,
              primary_valid, shadow_valid, shadow_latency_ms, provider_status,
              failure_code, estimated_microusd, primary_estimated_microusd, actual_microusd,
              primary_cache_status, shadow_cache_status, content_captured, created_at
       FROM evaluations WHERE project_id=?1 AND shadow_alias=?2 AND created_at>=?3
       ORDER BY created_at ASC`,
    ).bind(projectId, shadowAlias, sinceMs).all<Record<string, unknown>>();
    return result.results.map((row) => ({
      jobId: String(row.shadow_job_id),
      projectId: String(row.project_id),
      requestId: String(row.request_id),
      taskClass: String(row.task_class),
      primaryAlias: String(row.primary_alias),
      shadowAlias: String(row.shadow_alias),
      policyVersion: String(row.policy_version),
      catalogVersion: String(row.catalog_version),
      validatorVersion: String(row.validator_version),
      primaryValid: row.primary_valid === null ? null : Number(row.primary_valid) === 1,
      shadowValid: row.shadow_valid === null ? null : Number(row.shadow_valid) === 1,
      shadowLatencyMs: row.shadow_latency_ms === null ? null : Number(row.shadow_latency_ms),
      providerStatus: row.provider_status === null ? null : Number(row.provider_status),
      failureCode: typeof row.failure_code === "string" ? row.failure_code : null,
      estimatedMicrousd: Number(row.estimated_microusd),
      primaryEstimatedMicrousd: Number(row.primary_estimated_microusd),
      actualMicrousd: row.actual_microusd === null ? null : Number(row.actual_microusd),
      primaryCacheStatus: String(row.primary_cache_status),
      shadowCacheStatus: String(row.shadow_cache_status),
      contentCaptured: Number(row.content_captured) === 1,
      spendDay: new Date(Number(row.created_at)).toISOString().slice(0, 10),
      createdAt: Number(row.created_at),
    }));
  }

  async expiredCaptures(nowMs: number, limit: number): Promise<ExpiredCapture[]> {
    const result = await this.db.prepare(
      `SELECT id, content_r2_key FROM shadow_jobs
       WHERE content_r2_key IS NOT NULL AND capture_expires_at <= ?1
       ORDER BY capture_expires_at ASC LIMIT ?2`,
    ).bind(nowMs, limit).all<{ id: string; content_r2_key: string }>();
    return result.results.map((row) => ({ jobId: String(row.id), r2Key: String(row.content_r2_key) }));
  }

  async clearCapture(jobId: string, nowMs: number): Promise<void> {
    await this.db.prepare(
      `UPDATE shadow_jobs SET content_r2_key=NULL, content_encryption_version=NULL,
         capture_expires_at=NULL, updated_at=?1 WHERE id=?2`,
    ).bind(nowMs, jobId).run();
  }

  async markAbandoned(cutoffMs: number, nowMs: number): Promise<number> {
    const result = await this.db.prepare(
      `UPDATE shadow_jobs SET state='abandoned', error_code='claim_abandoned',
         finished_at=?1, updated_at=?1 WHERE state='started' AND started_at < ?2`,
    ).bind(nowMs, cutoffMs).run();
    return Number(result.meta.changes ?? 0);
  }
}

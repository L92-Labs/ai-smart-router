/**
 * D1-backed, metadata-only request activity ledger for the operator console.
 * Raw prompts, completions, provider bodies, and credentials never cross this
 * boundary. All reads are scoped by the authenticated project id.
 */

export interface RequestActivityWrite {
  id: string;
  projectId: string;
  requestId: string;
  keyId: string;
  modelAlias: string;
  reason: string;
  policyVersion: string;
  stream: boolean;
  status: number;
  upstreamStatus: number | null;
  durationMs: number;
  estimatedMicrousd: number;
  fallbackCount: number;
  cacheStatus: string;
  errorCode: string | null;
  streamOutcome: string | null;
  mode: string | null;
  pool: "all" | "glm" | "openai" | "anthropic" | "mistral";
  taskClass: string | null;
  riskClass: string | null;
  complexityScore: number | null;
  taskSubtype: string | null;
  classifierSource: string | null;
  classifierConfidence: number | null;
  policySource: string | null;
  affinity: string | null;
  attempts: number;
  escalations: number;
  experimentId: string | null;
  cohort: string | null;
  adaptiveRunId: string | null;
  adaptiveCohort: string | null;
  providerName: string | null;
  upstreamModel: string | null;
  gatewayLogId: string | null;
  generationId: string | null;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  timeToFirstTokenMs: number | null;
  actualMicrousd: number | null;
  costKind: "catalog_estimate" | "provider_reported";
  attemptTimeline: string | null;
  routerDecisionMs: number | null;
  upstreamHeadersMs: number | null;
  upstreamTtftMs: number | null;
  providerRoutingMode: string | null;
  openrouterLatencyMs: number | null;
  openrouterGenerationMs: number | null;
  openrouterModerationMs: number | null;
  openrouterNumFetches: number | null;
  openrouterRouter: string | null;
  openrouterUpstreamId: string | null;
  openrouterServiceTier: string | null;
  createdAt: number;
}

export type RequestActivityRow = RequestActivityWrite;

export interface ActivityFilters {
  limit: number;
  offset: number;
  outcome?: "success" | "error";
  model?: string;
  mode?: string;
  query?: string;
  from?: number;
  to?: number;
}

export interface ActivityStore {
  insert(row: RequestActivityWrite): Promise<void>;
  list(projectId: string, filters: ActivityFilters): Promise<RequestActivityRow[]>;
  find(projectId: string, id: string): Promise<RequestActivityRow | null>;
  deleteOlderThan(cutoffMs: number): Promise<number>;
}

const COLUMNS = `id, project_id, request_id, key_id, model_alias, reason,
  policy_version, stream, status, upstream_status, duration_ms,
  estimated_microusd, fallback_count, cache_status, error_code,
  stream_outcome, mode, task_class, risk_class, complexity_score,
  task_subtype, classifier_source, classifier_confidence, policy_source, affinity,
  attempts, escalations, experiment_id, cohort, adaptive_run_id,
  adaptive_cohort, provider_name, upstream_model, gateway_log_id,
  generation_id, finish_reason, input_tokens, output_tokens, reasoning_tokens,
  cache_read_tokens, time_to_first_token_ms, actual_microusd, cost_kind,
  attempt_timeline, router_decision_ms, upstream_headers_ms, upstream_ttft_ms,
  provider_routing_mode, openrouter_latency_ms, openrouter_generation_ms,
  openrouter_moderation_ms, openrouter_num_fetches, openrouter_router,
  openrouter_upstream_id, openrouter_service_tier, created_at, pool`;

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function toRow(row: Record<string, unknown>): RequestActivityRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    requestId: String(row.request_id),
    keyId: String(row.key_id),
    modelAlias: String(row.model_alias),
    reason: String(row.reason),
    policyVersion: String(row.policy_version),
    stream: Number(row.stream) === 1,
    status: Number(row.status),
    upstreamStatus: row.upstream_status === null ? null : Number(row.upstream_status),
    durationMs: Number(row.duration_ms),
    estimatedMicrousd: Number(row.estimated_microusd),
    fallbackCount: Number(row.fallback_count),
    cacheStatus: String(row.cache_status),
    errorCode: nullableString(row.error_code),
    streamOutcome: nullableString(row.stream_outcome),
    mode: nullableString(row.mode),
    pool: row.pool === "glm" || row.pool === "openai" || row.pool === "anthropic" ? row.pool : "all",
    taskClass: nullableString(row.task_class),
    riskClass: nullableString(row.risk_class),
    complexityScore: nullableNumber(row.complexity_score),
    taskSubtype: nullableString(row.task_subtype),
    classifierSource: nullableString(row.classifier_source),
    classifierConfidence: nullableNumber(row.classifier_confidence),
    policySource: nullableString(row.policy_source),
    affinity: nullableString(row.affinity),
    attempts: Number(row.attempts),
    escalations: Number(row.escalations),
    experimentId: nullableString(row.experiment_id),
    cohort: nullableString(row.cohort),
    adaptiveRunId: nullableString(row.adaptive_run_id),
    adaptiveCohort: nullableString(row.adaptive_cohort),
    providerName: nullableString(row.provider_name),
    upstreamModel: nullableString(row.upstream_model),
    gatewayLogId: nullableString(row.gateway_log_id),
    generationId: nullableString(row.generation_id),
    finishReason: nullableString(row.finish_reason),
    inputTokens: nullableNumber(row.input_tokens),
    outputTokens: nullableNumber(row.output_tokens),
    reasoningTokens: nullableNumber(row.reasoning_tokens),
    cacheReadTokens: nullableNumber(row.cache_read_tokens),
    timeToFirstTokenMs: nullableNumber(row.time_to_first_token_ms),
    actualMicrousd: nullableNumber(row.actual_microusd),
    costKind: row.cost_kind === "provider_reported" ? "provider_reported" : "catalog_estimate",
    attemptTimeline: nullableString(row.attempt_timeline),
    routerDecisionMs: nullableNumber(row.router_decision_ms),
    upstreamHeadersMs: nullableNumber(row.upstream_headers_ms),
    upstreamTtftMs: nullableNumber(row.upstream_ttft_ms),
    providerRoutingMode: nullableString(row.provider_routing_mode),
    openrouterLatencyMs: nullableNumber(row.openrouter_latency_ms),
    openrouterGenerationMs: nullableNumber(row.openrouter_generation_ms),
    openrouterModerationMs: nullableNumber(row.openrouter_moderation_ms),
    openrouterNumFetches: nullableNumber(row.openrouter_num_fetches),
    openrouterRouter: nullableString(row.openrouter_router),
    openrouterUpstreamId: nullableString(row.openrouter_upstream_id),
    openrouterServiceTier: nullableString(row.openrouter_service_tier),
    createdAt: Number(row.created_at),
  };
}

export class D1ActivityStore implements ActivityStore {
  constructor(private readonly db: D1Database) {}

  async insert(row: RequestActivityWrite): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO request_activity (${COLUMNS})
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,
                 ?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,
                 ?29,?30,?31,?32,?33,?34,?35,?36,?37,?38,?39,?40,?41,?42,
                 ?43,?44,?45,?46,?47,?48,?49,?50,?51,?52,?53,?54,?55,?56,?57)`,
      )
      .bind(
        row.id,
        row.projectId,
        row.requestId,
        row.keyId,
        row.modelAlias,
        row.reason,
        row.policyVersion,
        row.stream ? 1 : 0,
        row.status,
        row.upstreamStatus,
        row.durationMs,
        row.estimatedMicrousd,
        row.fallbackCount,
        row.cacheStatus,
        row.errorCode,
        row.streamOutcome,
        row.mode,
        row.taskClass,
        row.riskClass,
        row.complexityScore,
        row.taskSubtype,
        row.classifierSource,
        row.classifierConfidence,
        row.policySource,
        row.affinity,
        row.attempts,
        row.escalations,
        row.experimentId,
        row.cohort,
        row.adaptiveRunId,
        row.adaptiveCohort,
        row.providerName,
        row.upstreamModel,
        row.gatewayLogId,
        row.generationId,
        row.finishReason,
        row.inputTokens,
        row.outputTokens,
        row.reasoningTokens,
        row.cacheReadTokens,
        row.timeToFirstTokenMs,
        row.actualMicrousd,
        row.costKind,
        row.attemptTimeline,
        row.routerDecisionMs,
        row.upstreamHeadersMs,
        row.upstreamTtftMs,
        row.providerRoutingMode,
        row.openrouterLatencyMs,
        row.openrouterGenerationMs,
        row.openrouterModerationMs,
        row.openrouterNumFetches,
        row.openrouterRouter,
        row.openrouterUpstreamId,
        row.openrouterServiceTier,
        row.createdAt,
        row.pool,
      )
      .run();
  }

  async enrichOpenRouter(
    projectId: string,
    generationId: string,
    metadata: {
      providerName: string | null;
      finishReason: string | null;
      inputTokens: number | null;
      outputTokens: number | null;
      reasoningTokens: number | null;
      cacheReadTokens: number | null;
      actualMicrousd: number | null;
      latencyMs: number | null;
      generationMs: number | null;
      moderationMs: number | null;
      numFetches: number | null;
      router: string | null;
      upstreamId: string | null;
      serviceTier: string | null;
    },
  ): Promise<void> {
    await this.db.prepare(
      `UPDATE request_activity SET
         provider_name=COALESCE(?3, provider_name),
         finish_reason=COALESCE(?4, finish_reason),
         input_tokens=COALESCE(?5, input_tokens),
         output_tokens=COALESCE(?6, output_tokens),
         reasoning_tokens=COALESCE(?7, reasoning_tokens),
         cache_read_tokens=COALESCE(?8, cache_read_tokens),
         actual_microusd=COALESCE(?9, actual_microusd),
         cost_kind=CASE WHEN ?9 IS NULL THEN cost_kind ELSE 'provider_reported' END,
         openrouter_latency_ms=?10, openrouter_generation_ms=?11,
         openrouter_moderation_ms=?12, openrouter_num_fetches=?13,
         openrouter_router=?14, openrouter_upstream_id=?15,
         openrouter_service_tier=?16
       WHERE project_id=?1 AND generation_id=?2`,
    ).bind(
      projectId,
      generationId,
      metadata.providerName,
      metadata.finishReason,
      metadata.inputTokens,
      metadata.outputTokens,
      metadata.reasoningTokens,
      metadata.cacheReadTokens,
      metadata.actualMicrousd,
      metadata.latencyMs,
      metadata.generationMs,
      metadata.moderationMs,
      metadata.numFetches,
      metadata.router,
      metadata.upstreamId,
      metadata.serviceTier,
    ).run();
  }

  async list(projectId: string, filters: ActivityFilters): Promise<RequestActivityRow[]> {
    const clauses = ["project_id = ?1"];
    const values: unknown[] = [projectId];
    const bind = (value: unknown): string => {
      values.push(value);
      return `?${values.length}`;
    };
    if (filters.outcome !== undefined) {
      clauses.push(filters.outcome === "success" ? "status < 400" : "status >= 400");
    }
    if (filters.model !== undefined) {
      clauses.push(`model_alias = ${bind(filters.model)}`);
    }
    if (filters.mode !== undefined) {
      clauses.push(`mode = ${bind(filters.mode)}`);
    }
    if (filters.query !== undefined) {
      const query = `%${filters.query}%`;
      const requestParam = bind(query);
      const modelParam = bind(query);
      const reasonParam = bind(query);
      const errorParam = bind(query);
      clauses.push(`(request_id LIKE ${requestParam} OR model_alias LIKE ${modelParam} OR reason LIKE ${reasonParam} OR error_code LIKE ${errorParam})`);
    }
    if (filters.from !== undefined) {
      clauses.push(`created_at >= ${bind(filters.from)}`);
    }
    if (filters.to !== undefined) {
      clauses.push(`created_at <= ${bind(filters.to)}`);
    }
    const limitParam = bind(filters.limit);
    const offsetParam = bind(filters.offset);
    const result = await this.db
      .prepare(
        `SELECT ${COLUMNS} FROM request_activity
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, id DESC LIMIT ${limitParam} OFFSET ${offsetParam}`,
      )
      .bind(...values)
      .all<Record<string, unknown>>();
    return result.results.map(toRow);
  }

  async find(projectId: string, id: string): Promise<RequestActivityRow | null> {
    const row = await this.db
      .prepare(`SELECT ${COLUMNS} FROM request_activity WHERE project_id = ?1 AND id = ?2 LIMIT 1`)
      .bind(projectId, id)
      .first<Record<string, unknown>>();
    return row === null ? null : toRow(row);
  }

  async deleteOlderThan(cutoffMs: number): Promise<number> {
    const result = await this.db
      .prepare("DELETE FROM request_activity WHERE created_at < ?1")
      .bind(cutoffMs)
      .run();
    return Number(result.meta?.changes ?? 0);
  }
}

export const ACTIVITY_RETENTION_DAYS = 30;

export async function runActivityRetention(db: D1Database, nowMs = Date.now()): Promise<number> {
  const cutoff = nowMs - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return new D1ActivityStore(db).deleteOlderThan(cutoff);
}

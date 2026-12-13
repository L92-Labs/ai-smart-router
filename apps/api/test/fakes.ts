/**
 * In-memory fakes for D1, KV, R2, and the upstream provider adapter.
 * The app talks to bindings through narrow repository/adapter
 * interfaces, so these fakes exercise the real Hono pipeline without
 * Workers or network (TRD §13: interfaces with fakes).
 *
 * FakeUpstream mirrors the real adapter's transport contract: response
 * bodies are wrapped with the stream watchdog using the caller's
 * deadline budgets, so integration tests observe real stream timeout
 * behavior (TRD §6 step 12).
 */
import { attachStreamWatchdog } from "../src/providers/watchdog";
import type { ProviderAdapter, UpstreamCacheControl, UpstreamChatRequest, UpstreamDeadlineOptions } from "../src/providers/types";
import type { ShadowQueueMessage } from "../src/shadow/types";

export interface FakeKeyRow {
  id: string;
  prefix: string;
  key_salt: string;
  key_hash: string;
  project_id: string;
  role: string;
  status: string;
  created_at: number;
}

export interface FakeProjectRow {
  id: string;
  name: string;
  environment: string;
  status: string;
  default_mode: string;
  default_pool?: string;
  allowed_models: string;
  daily_request_limit: number;
  created_at: number;
  shadow_enabled: number;
  shadow_target_alias: string | null;
  shadow_sample_bps: number;
  shadow_per_request_cap_microusd: number;
  shadow_daily_cap_microusd: number;
  shadow_capture_content: number;
  shadow_retention_days: number;
}

export interface FakePolicyRow {
  id: string;
  project_id: string;
  version: string;
  status: string;
  document: string;
  doc_hash: string;
  created_at: number;
  accepted_at: number | null;
  created_by_key_id?: string | null;
  create_reason?: string | null;
}

export interface FakeExperimentRow {
  id: string;
  project_id: string;
  pool: string;
  name: string;
  state: "draft" | "running" | "stopped" | "completed";
  scope: "request" | "session";
  control_selector: string;
  treatment_policy_version: string;
  treatment_policy_hash: string;
  allocation_bps: number;
  guardrails: string;
  created_by_key_id: string | null;
  created_at: number;
  started_at: number | null;
  stopped_at: number | null;
  stopped_reason: string | null;
  updated_at: number;
}

export interface FakeObservationRow {
  experiment_id: string;
  request_id: string;
  project_id: string;
  pool: string;
  cohort: "control" | "treatment";
  policy_version: string;
  model_alias: string;
  task_class: string;
  success: number;
  error_code: string | null;
  duration_ms: number;
  estimated_microusd: number;
  adaptive_split_key?: string;
  created_at: number;
}

export interface FakeOutcomeRow {
  id: string;
  project_id: string;
  request_id: string;
  experiment_id: string;
  cohort: "control" | "treatment";
  signal_type: string;
  reward: number;
  validator_version: string;
  idempotency_key: string | null;
  created_at: number;
}

export interface FakeAuditRow {
  id: string;
  project_id: string;
  actor_key_id: string | null;
  actor_pseudonym: string;
  action: string;
  target_type: string;
  target_id: string;
  before_hash: string | null;
  after_hash: string | null;
  reason: string;
  created_at: number;
}

// ---- Stage 5 rows -----------------------------------------------------------

export interface FakeAdaptiveConfigRow {
  project_id: string;
  enabled: number;
  min_train_samples: number;
  min_holdout_samples: number;
  quality_margin: number;
  max_uncertainty: number;
  holdout_bps: number;
  exploration_bps: number;
  drift_min_samples: number;
  drift_max_quality_drop: number;
  drift_max_error_delta: number;
  required_cost_reduction_bps: number;
  retention_days: number;
  updated_by_key_id: string | null;
  updated_at: number;
  created_at: number;
}

export interface FakePromotionRow {
  id: string;
  project_id: string;
  alias: string;
  state: "accepted" | "retired";
  evidence_source: "shadow_report" | "stage4_experiment";
  evidence_id: string;
  evidence_hash: string;
  evidence_sample_count: number;
  accepted_by_key_id: string | null;
  accepted_pseudonym: string;
  accept_reason: string;
  retired_by_key_id: string | null;
  retired_pseudonym: string | null;
  retire_reason: string | null;
  accepted_at: number;
  retired_at: number | null;
  updated_at: number;
}

export interface FakeAdaptiveRunRow {
  id: string;
  project_id: string;
  pool: "all" | "glm" | "openai" | "anthropic";
  source: "scheduled" | "admin";
  source_policy_version: string;
  source_policy_hash: string;
  state: "running" | "eligible" | "rejected" | "failed";
  config_snapshot: string;
  config_hash: string;
  train_window_start: number;
  train_window_end: number;
  holdout_window_start: number;
  holdout_window_end: number;
  train_count: number;
  holdout_count: number;
  static_holdout_n: number;
  learned_holdout_n: number;
  static_quality_lcb: number | null;
  learned_quality_lcb: number | null;
  static_reward_mean: number | null;
  learned_reward_mean: number | null;
  static_error_rate: number | null;
  learned_error_rate: number | null;
  static_p95_latency_ms: number | null;
  learned_p95_latency_ms: number | null;
  static_cost_per_success_microusd: number | null;
  learned_cost_per_success_microusd: number | null;
  cost_reduction_bps: number | null;
  cost_components: string;
  segment_count: number;
  decision: "eligible" | "rejected";
  rejection_code: string | null;
  failure_code: string | null;
  draft_hash: string | null;
  created_at: number;
  finished_at: number | null;
  updated_at: number;
}

export interface FakeSegmentRouteRow {
  run_id: string;
  segment_key: string;
  selected_alias: string;
  safe_alias: string;
  exploration_alias: string | null;
  samples_train: number;
  reward_mean: number | null;
  reward_lcb: number | null;
  uncertainty: number;
  success_rate: number | null;
  error_rate: number | null;
  p95_latency_ms: number | null;
  cost_per_success_microusd: number | null;
  total_cost_microusd: number;
  confident: number;
  created_at: number;
}

export interface FakeDeploymentRow {
  id: string;
  project_id: string;
  run_id: string;
  state: "inactive" | "active" | "reverted";
  source_policy_version: string;
  source_policy_hash: string;
  previous_policy_version: string;
  previous_policy_hash: string;
  activated_by_key_id: string | null;
  activated_pseudonym: string;
  activation_reason: string;
  activated_at: number;
  reverted_by_key_id: string | null;
  reverted_pseudonym: string | null;
  revert_reason: string | null;
  reverted_at: number | null;
  updated_at: number;
}

export interface FakeAdaptiveObservationRow {
  project_id: string;
  pool: "all" | "glm" | "openai" | "anthropic";
  request_id: string;
  run_id: string;
  deployment_id: string;
  segment_key: string;
  cohort: "holdout" | "learned" | "explore" | "safe";
  policy_version: string;
  model_alias: string;
  task_class: string;
  success: number;
  error_code: string | null;
  duration_ms: number;
  total_microusd: number;
  cost_components: string;
  adaptive_split_key?: string;
  created_at: number;
}

export interface FakeAdaptiveOutcomeRow {
  id: string;
  project_id: string;
  pool: "all" | "glm" | "openai" | "anthropic";
  request_id: string;
  run_id: string;
  cohort: "holdout" | "learned" | "explore" | "safe";
  signal_type: string;
  reward: number;
  validator_version: string;
  idempotency_key: string | null;
  created_at: number;
}

export interface FakeAdaptiveAuditRow {
  id: string;
  project_id: string;
  actor_key_id: string | null;
  actor_pseudonym: string;
  action: string;
  target_type: string;
  target_id: string;
  before_hash: string | null;
  after_hash: string | null;
  reason: string;
  created_at: number;
}

export interface FakeEvaluationRow {
  project_id: string;
  shadow_alias: string;
  shadow_valid: number;
  shadow_latency_ms: number;
  estimated_microusd: number;
  created_at: number;
}

export interface FakeRequestActivityRow {
  id: string;
  project_id: string;
  request_id: string;
  key_id: string;
  model_alias: string;
  reason: string;
  policy_version: string;
  stream: number;
  status: number;
  upstream_status: number | null;
  duration_ms: number;
  estimated_microusd: number;
  fallback_count: number;
  cache_status: string;
  error_code: string | null;
  stream_outcome: string | null;
  mode: string | null;
  pool?: string;
  task_class: string | null;
  risk_class: string | null;
  complexity_score?: number | null;
  task_subtype?: string | null;
  classifier_source?: string | null;
  classifier_confidence?: number | null;
  policy_source: string | null;
  affinity: string | null;
  attempts: number;
  escalations: number;
  experiment_id: string | null;
  cohort: string | null;
  adaptive_run_id: string | null;
  adaptive_cohort: string | null;
  provider_name: string | null;
  upstream_model: string | null;
  gateway_log_id: string | null;
  generation_id: string | null;
  finish_reason: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_tokens: number | null;
  time_to_first_token_ms: number | null;
  actual_microusd: number | null;
  cost_kind: "catalog_estimate" | "provider_reported";
  attempt_timeline: string | null;
  router_decision_ms?: number | null;
  upstream_headers_ms?: number | null;
  upstream_ttft_ms?: number | null;
  provider_routing_mode?: string | null;
  openrouter_latency_ms?: number | null;
  openrouter_generation_ms?: number | null;
  openrouter_moderation_ms?: number | null;
  openrouter_num_fetches?: number | null;
  openrouter_router?: string | null;
  openrouter_upstream_id?: string | null;
  openrouter_service_tier?: string | null;
  created_at: number;
}

interface FakeProviderRoutingRow {
  project_id: string;
  mode: string;
  pinned_provider: string | null;
  allow_fallbacks: number;
  zdr: number;
  data_collection: string;
  preferred_max_latency_seconds: number | null;
  preferred_min_throughput: number | null;
  updated_at: number;
  created_at: number;
}

interface FakeProviderRoutingAuditRow {
  id: string;
  project_id: string;
  actor_pseudonym: string;
  before_hash: string;
  after_hash: string;
  reason: string;
  created_at: number;
}

interface BoundStatement {
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export class FakeD1 {
  readonly keys = new Map<string, FakeKeyRow>();
  readonly projects = new Map<string, FakeProjectRow>();
  readonly policies = new Map<string, FakePolicyRow>();
  readonly usage = new Map<string, number>();
  readonly experiments = new Map<string, FakeExperimentRow>();
  readonly observations = new Map<string, FakeObservationRow>();
  readonly outcomes = new Map<string, FakeOutcomeRow>();
  readonly audit: FakeAuditRow[] = [];
  readonly requestActivity = new Map<string, FakeRequestActivityRow>();
  readonly poolAudit: Array<{ id: string; project_id: string; actor_pseudonym: string; old_pool: string; new_pool: string; reason: string; created_at: number }> = [];
  readonly providerRoutingConfig = new Map<string, FakeProviderRoutingRow>();
  readonly providerRoutingAudit: FakeProviderRoutingAuditRow[] = [];
  /** Keyed `${projectId}:${taskKey}` → current pin (ADR-0029). */
  readonly taskRoutes = new Map<string, { alias: string; updatedAt: number; updatedBy: string }>();
  readonly taskRouteAudit: Array<{
    id: string;
    project_id: string;
    actor_pseudonym: string;
    task_key: string;
    old_alias: string | null;
    new_alias: string | null;
    reason: string;
    created_at: number;
  }> = [];
  /** Keyed `${projectId}:${profileId}` → current routing profile (ADR-0031). */
  readonly routingProfiles = new Map<string, {
    modelPool: string;
    providerPool: string;
    isDefault: number;
    updatedAt: number;
    updatedBy: string;
  }>();
  readonly defaultRoutingProfile = new Map<string, string>();
  readonly routingProfileAudit: Array<{
    id: string;
    project_id: string;
    actor_pseudonym: string;
    profile_id: string;
    before_json: string | null;
    after_json: string | null;
    reason: string;
    created_at: number;
  }> = [];
  readonly touchedKeys: Array<{ id: string; ts: number }> = [];
  /** Test knob: make observation persistence fail (harmless by contract). */
  failObservations = false;
  /** Every SQL statement handed to prepare(), in order. */
  readonly statements: string[] = [];

  // ---- Stage 5 state -------------------------------------------------------
  readonly adaptiveConfig = new Map<string, FakeAdaptiveConfigRow>();
  readonly promotions = new Map<string, FakePromotionRow>();
  readonly adaptiveRuns = new Map<string, FakeAdaptiveRunRow>();
  readonly adaptiveSegments = new Map<string, FakeSegmentRouteRow>();
  readonly adaptiveDeployments = new Map<string, FakeDeploymentRow>();
  readonly adaptiveObservations = new Map<string, FakeAdaptiveObservationRow>();
  readonly adaptiveOutcomes = new Map<string, FakeAdaptiveOutcomeRow>();
  readonly adaptiveAudit: FakeAdaptiveAuditRow[] = [];
  readonly evaluations = new Map<string, FakeEvaluationRow>();
  /** Test knob: make adaptive observation persistence fail (contained). */
  failAdaptiveObservations = false;

  prepare(sql: string): { bind(...values: unknown[]): BoundStatement } & BoundStatement {
    this.statements.push(sql);
    // Lazy + memoized: building a statement executes nothing; the mapped
    // statement is computed once on first execution (bound or not).
    const lazy = (values: () => unknown[]): BoundStatement => {
      let cached: BoundStatement | null = null;
      const resolve = (): BoundStatement => {
        if (cached === null) cached = this.statementFor(sql, values());
        return cached;
      };
      return {
        first: <T>() => resolve().first<T>(),
        all: <T>() => resolve().all<T>(),
        run: () => resolve().run(),
      };
    };
    let bound: unknown[] | null = null;
    const unbound = lazy(() => bound ?? []);
    return {
      ...unbound,
      bind: (...values: unknown[]) => {
        bound = values;
        return lazy(() => values);
      },
    };
  }

  /** Sequential execution of batched statements (D1 runs them in one transaction). */
  async batch(
    statements: Array<BoundStatement>,
  ): Promise<Array<{ success: boolean; meta?: { changes?: number } }>> {
    const results: Array<{ success: boolean; meta?: { changes?: number } }> = [];
    for (const stmt of statements) {
      results.push(await stmt.run());
    }
    return results;
  }

  private statementFor(sql: string, values: unknown[]): BoundStatement {
    // Whitespace-normalized view for regex matching: real SQL is
    // prettier-formatted with embedded newlines/indentation.
    const norm = sql.replace(/\s+/g, " ");
    // The health probe ONLY — anchored, so "EXISTS (SELECT 1 FROM ...)"
    // subqueries inside real statements never match it.
    if (/^SELECT 1( AS ok)?$/i.test(norm.trim())) {
      return this.ok({ ok: 1 });
    }
    if (/INSERT INTO project_pool_audit/i.test(norm)) {
      const project = this.projects.get(String(values[5]));
      if (project === undefined || (project.default_pool ?? "all") === String(values[2])) return this.ok(null, 0);
      this.poolAudit.push({
        id: String(values[0]), project_id: project.id,
        actor_pseudonym: String(values[1]), old_pool: project.default_pool ?? "all",
        new_pool: String(values[2]), reason: String(values[3]), created_at: Number(values[4]),
      });
      return this.ok(null, 1);
    }
    if (/^UPDATE projects SET default_pool/i.test(norm)) {
      const project = this.projects.get(String(values[1]));
      if (project === undefined || !this.poolAudit.some((row) => row.id === String(values[2]) && row.project_id === project.id)) return this.ok(null, 0);
      project.default_pool = String(values[0]);
      return this.ok(null, 1);
    }
    if (/^SELECT actor_pseudonym, old_pool, new_pool, reason, created_at FROM project_pool_audit/i.test(norm)) {
      return this.okResults(this.poolAudit.filter((row) => row.project_id === String(values[0]))
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(0, Number(values[1])));
    }
    // ---- Task-route pins (ADR-0029) ---------------------------------------
    if (/^SELECT task_key, alias, updated_at, updated_by FROM project_task_routes WHERE project_id = \?1 ORDER BY task_key$/i.test(norm)) {
      const projectId = String(values[0]);
      const rows = [...this.taskRoutes.entries()]
        .filter(([key]) => key.startsWith(`${projectId}:`))
        .map(([key, value]) => ({
          project_id: projectId,
          task_key: key.slice(projectId.length + 1),
          alias: value.alias,
          updated_at: value.updatedAt,
          updated_by: value.updatedBy,
        }))
        .sort((a, b) => a.task_key.localeCompare(b.task_key));
      return this.okResults(rows);
    }
    if (/^SELECT actor_pseudonym, task_key, old_alias, new_alias, reason, created_at FROM project_task_route_audit/i.test(norm)) {
      const projectId = String(values[0]);
      const rows = this.taskRouteAudit
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(0, Number(values[1]));
      return this.okResults(rows);
    }
    if (/^SELECT actor_pseudonym, profile_id, before_json, after_json, reason, created_at FROM project_routing_profile_audit WHERE project_id = \?1 ORDER BY created_at DESC, id DESC LIMIT \?2$/i.test(norm)) {
      const projectId = String(values[0]);
      const rows = this.routingProfileAudit
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(0, Number(values[1]));
      return this.okResults(rows);
    }
    if (/^SELECT alias FROM project_task_routes WHERE project_id = \?1 AND task_key = \?2$/i.test(norm)) {
      const entry = this.taskRoutes.get(`${String(values[0])}:${String(values[1])}`);
      return this.ok(entry === undefined ? null : { alias: entry.alias });
    }
    if (/INSERT INTO project_task_route_audit/i.test(norm)) {
      this.taskRouteAudit.push({
        id: String(values[0]),
        project_id: String(values[1]),
        actor_pseudonym: String(values[2]),
        task_key: String(values[3]),
        old_alias: asStringOrNull(values[4]),
        new_alias: asStringOrNull(values[5]),
        reason: String(values[6]),
        created_at: Number(values[7]),
      });
      return this.ok(null, 1);
    }
    if (/^DELETE FROM project_task_routes WHERE project_id = \?1 AND task_key = \?2$/i.test(norm)) {
      const deleted = this.taskRoutes.delete(`${String(values[0])}:${String(values[1])}`);
      return this.ok(null, deleted ? 1 : 0);
    }
    if (/INSERT INTO project_task_routes/i.test(norm)) {
      this.taskRoutes.set(`${String(values[0])}:${String(values[1])}`, {
        alias: String(values[2]),
        updatedAt: Number(values[3]),
        updatedBy: String(values[4]),
      });
      return this.ok(null, 1);
    }
    // ---- Routing profiles ("scenarios", ADR-0031) --------------------------
    if (/^SELECT profile_id, model_pool, provider_pool, is_default, updated_at, updated_by FROM project_routing_profiles WHERE project_id = \?1 AND profile_id = \?2$/i.test(norm)) {
      const entry = this.routingProfiles.get(`${String(values[0])}:${String(values[1])}`);
      return this.ok(entry === undefined ? null : {
        profile_id: String(values[1]),
        model_pool: entry.modelPool,
        provider_pool: entry.providerPool,
        is_default: entry.isDefault,
        updated_at: entry.updatedAt,
        updated_by: entry.updatedBy,
      });
    }
    if (/^SELECT profile_id, model_pool, provider_pool, is_default, updated_at, updated_by FROM project_routing_profiles WHERE project_id = \?1 ORDER BY profile_id$/i.test(norm)) {
      const projectId = String(values[0]);
      const rows = [...this.routingProfiles.entries()]
        .filter(([key]) => key.startsWith(`${projectId}:`))
        .map(([key, value]) => ({
          profile_id: key.slice(projectId.length + 1),
          model_pool: value.modelPool,
          provider_pool: value.providerPool,
          is_default: value.isDefault,
          updated_at: value.updatedAt,
          updated_by: value.updatedBy,
        }))
        .sort((a, b) => a.profile_id.localeCompare(b.profile_id));
      return this.okResults(rows);
    }
    if (/^SELECT default_profile_id FROM projects WHERE id = \?1$/i.test(norm)) {
      const value = this.defaultRoutingProfile.get(String(values[0]));
      return this.ok(value === undefined ? null : { default_profile_id: value });
    }
    if (/INSERT INTO project_routing_profile_audit/i.test(norm)) {
      this.routingProfileAudit.push({
        id: String(values[0]),
        project_id: String(values[1]),
        actor_pseudonym: String(values[2]),
        profile_id: String(values[3]),
        before_json: asStringOrNull(values[4]),
        after_json: asStringOrNull(values[5]),
        reason: String(values[6]),
        created_at: Number(values[7]),
      });
      return this.ok(null, 1);
    }
    if (/INSERT INTO project_routing_profiles/i.test(norm)) {
      this.routingProfiles.set(`${String(values[0])}:${String(values[1])}`, {
        modelPool: String(values[2]),
        providerPool: String(values[3]),
        isDefault: Number(values[4]),
        updatedAt: Number(values[5]),
        updatedBy: String(values[6]),
      });
      return this.ok(null, 1);
    }
    if (/^UPDATE project_routing_profiles SET is_default = 0 WHERE project_id = \?1 AND profile_id <> \?2$/i.test(norm)) {
      const prefix = `${String(values[0])}:`;
      for (const [key, value] of this.routingProfiles) {
        if (key.startsWith(prefix) && key.slice(prefix.length) !== String(values[1])) value.isDefault = 0;
      }
      return this.ok(null, 1);
    }
    if (/^UPDATE projects SET default_profile_id = \?2 WHERE id = \?1$/i.test(norm)) {
      // binds: ?1 = project id, ?2 = profile id.
      this.defaultRoutingProfile.set(String(values[0]), String(values[1]));
      return this.ok(null, 1);
    }
    if (/^UPDATE projects SET default_profile_id = NULL WHERE id = \?1 AND default_profile_id = \?2$/i.test(norm)) {
      const projectId = String(values[0]);
      if (this.defaultRoutingProfile.get(projectId) === String(values[1])) {
        this.defaultRoutingProfile.delete(projectId);
        return this.ok(null, 1);
      }
      return this.ok(null, 0);
    }
    if (/^DELETE FROM project_routing_profiles WHERE project_id = \?1 AND profile_id = \?2$/i.test(norm)) {
      const deleted = this.routingProfiles.delete(`${String(values[0])}:${String(values[1])}`);
      return this.ok(null, deleted ? 1 : 0);
    }
    if (/INSERT INTO api_keys/i.test(norm)) {
      this.keys.set(String(values[1]), {
        id: String(values[0]),
        prefix: String(values[1]),
        key_salt: String(values[2]),
        key_hash: String(values[3]),
        project_id: String(values[4]),
        role: String(values[5]),
        status: "active",
        created_at: Number(values[6]),
      });
      return this.ok(null, 1);
    }
    if (/INSERT INTO key_audit_events/i.test(norm)) return this.ok(null, 1);
    if (/UPDATE api_keys SET status='revoked'/i.test(norm)) {
      const row = [...this.keys.values()].find((key) => key.project_id === String(values[0]) && key.id === String(values[1]) && key.status === "active");
      if (row === undefined) return this.ok(null, 0);
      row.status = "revoked";
      return this.ok(null, 1);
    }
    if (/SELECT id, prefix, role, status, created_at, last_used_at FROM api_keys WHERE project_id=\?1 AND id=\?2/i.test(norm)) {
      const key = [...this.keys.values()].find((row) => row.project_id === String(values[0]) && row.id === String(values[1]));
      return this.ok(key === undefined ? null : { ...key, last_used_at: null });
    }
    if (/SELECT id, prefix, role, status, created_at, last_used_at FROM api_keys WHERE project_id=\?1 ORDER BY/i.test(norm)) {
      const rows = [...this.keys.values()].filter((row) => row.project_id === String(values[0])).map((row) => ({ ...row, last_used_at: null }));
      return this.okResults(rows);
    }
    if (/FROM api_keys/i.test(norm)) {
      const prefix = String(values[0]);
      const key = [...this.keys.values()].find((k) => k.prefix === prefix);
      if (key === undefined) return this.ok(null);
      const project = this.projects.get(key.project_id);
      if (project === undefined) return this.ok(null);
      return this.ok({
        id: key.id,
        prefix: key.prefix,
        key_salt: key.key_salt,
        key_hash: key.key_hash,
        role: key.role,
        status: key.status,
        created_at: key.created_at,
        project_id: project.id,
        name: project.name,
        environment: project.environment,
        project_status: project.status,
        default_mode: project.default_mode,
        default_pool: project.default_pool ?? "all",
        allowed_models: project.allowed_models,
        daily_request_limit: project.daily_request_limit,
        shadow_enabled: project.shadow_enabled,
        shadow_target_alias: project.shadow_target_alias,
        shadow_sample_bps: project.shadow_sample_bps,
        shadow_per_request_cap_microusd: project.shadow_per_request_cap_microusd,
        shadow_daily_cap_microusd: project.shadow_daily_cap_microusd,
        shadow_capture_content: project.shadow_capture_content,
        shadow_retention_days: project.shadow_retention_days,
      });
    }
    if (/UPDATE api_keys SET last_used_at/i.test(norm)) {
      const id = String(values[1]);
      const ts = Number(values[0]);
      const key = [...this.keys.values()].find((k) => k.id === id);
      if (key !== undefined) this.touchedKeys.push({ id, ts });
      return this.ok({ success: true });
    }
    if (/ON CONFLICT\(project_id, day\)/i.test(norm)) {
      const projectId = String(values[0]);
      const day = String(values[1]);
      const usageKey = `${projectId}|${day}`;
      const next = (this.usage.get(usageKey) ?? 0) + 1;
      this.usage.set(usageKey, next);
      return this.ok({ n: next });
    }

    if (/INSERT INTO request_activity/i.test(norm)) {
      const row: FakeRequestActivityRow = {
        id: String(values[0]),
        project_id: String(values[1]),
        request_id: String(values[2]),
        key_id: String(values[3]),
        model_alias: String(values[4]),
        reason: String(values[5]),
        policy_version: String(values[6]),
        stream: Number(values[7]),
        status: Number(values[8]),
        upstream_status: values[9] === null ? null : Number(values[9]),
        duration_ms: Number(values[10]),
        estimated_microusd: Number(values[11]),
        fallback_count: Number(values[12]),
        cache_status: String(values[13]),
        error_code: asStringOrNull(values[14]),
        stream_outcome: asStringOrNull(values[15]),
        mode: asStringOrNull(values[16]),
        task_class: asStringOrNull(values[17]),
        risk_class: asStringOrNull(values[18]),
        complexity_score: values[19] === null ? null : Number(values[19]),
        task_subtype: asStringOrNull(values[20]),
        classifier_source: asStringOrNull(values[21]),
        classifier_confidence: values[22] === null ? null : Number(values[22]),
        policy_source: asStringOrNull(values[23]),
        affinity: asStringOrNull(values[24]),
        attempts: Number(values[25]),
        escalations: Number(values[26]),
        experiment_id: asStringOrNull(values[27]),
        cohort: asStringOrNull(values[28]),
        adaptive_run_id: asStringOrNull(values[29]),
        adaptive_cohort: asStringOrNull(values[30]),
        provider_name: asStringOrNull(values[31]),
        upstream_model: asStringOrNull(values[32]),
        gateway_log_id: asStringOrNull(values[33]),
        generation_id: asStringOrNull(values[34]),
        finish_reason: asStringOrNull(values[35]),
        input_tokens: values[36] === null ? null : Number(values[36]),
        output_tokens: values[37] === null ? null : Number(values[37]),
        reasoning_tokens: values[38] === null ? null : Number(values[38]),
        cache_read_tokens: values[39] === null ? null : Number(values[39]),
        time_to_first_token_ms: values[40] === null ? null : Number(values[40]),
        actual_microusd: values[41] === null ? null : Number(values[41]),
        cost_kind: values[42] === "provider_reported" ? "provider_reported" : "catalog_estimate",
        attempt_timeline: asStringOrNull(values[43]),
        router_decision_ms: values[44] === null ? null : Number(values[44]),
        upstream_headers_ms: values[45] === null ? null : Number(values[45]),
        upstream_ttft_ms: values[46] === null ? null : Number(values[46]),
        provider_routing_mode: asStringOrNull(values[47]),
        openrouter_latency_ms: values[48] === null ? null : Number(values[48]),
        openrouter_generation_ms: values[49] === null ? null : Number(values[49]),
        openrouter_moderation_ms: values[50] === null ? null : Number(values[50]),
        openrouter_num_fetches: values[51] === null ? null : Number(values[51]),
        openrouter_router: asStringOrNull(values[52]),
        openrouter_upstream_id: asStringOrNull(values[53]),
        openrouter_service_tier: asStringOrNull(values[54]),
        created_at: Number(values[55]),
        pool: typeof values[56] === "string" ? values[56] : "all",
      };
      this.requestActivity.set(row.id, row);
      return this.ok({ success: true });
    }
    if (/FROM request_activity WHERE project_id = \?1 AND id = \?2/i.test(norm)) {
      const row = this.requestActivity.get(String(values[1]));
      return this.ok(row?.project_id === String(values[0]) ? row : null);
    }
    if (/DELETE FROM request_activity WHERE created_at < \?1/i.test(norm)) {
      const cutoff = Number(values[0]);
      let changes = 0;
      for (const [id, row] of this.requestActivity) {
        if (row.created_at < cutoff) {
          this.requestActivity.delete(id);
          changes += 1;
        }
      }
      return this.ok(null, changes);
    }
    if (/FROM request_activity/i.test(norm)) {
      const projectId = String(values[0]);
      const limit = Number(values[values.length - 2]);
      const offset = Number(values[values.length - 1]);
      const rows = [...this.requestActivity.values()]
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(offset, offset + limit);
      return this.okResults(rows);
    }
    if (/FROM provider_routing_config WHERE project_id = \?1 LIMIT 1/i.test(norm)) {
      const row = this.providerRoutingConfig.get(String(values[0]));
      return this.ok(row === undefined ? null : { ...row });
    }
    if (/INSERT INTO provider_routing_config/i.test(norm)) {
      const projectId = String(values[0]);
      const prior = this.providerRoutingConfig.get(projectId);
      this.providerRoutingConfig.set(projectId, {
        project_id: projectId,
        mode: String(values[1]),
        pinned_provider: asStringOrNull(values[2]),
        allow_fallbacks: Number(values[3]),
        zdr: Number(values[4]),
        data_collection: String(values[5]),
        preferred_max_latency_seconds: typeof values[6] === "number" ? values[6] : null,
        preferred_min_throughput: typeof values[7] === "number" ? values[7] : null,
        updated_at: Number(values[9]),
        created_at: prior?.created_at ?? Number(values[9]),
      });
      return this.ok(null, 1);
    }
    if (/INSERT INTO provider_routing_audit/i.test(norm)) {
      this.providerRoutingAudit.push({
        id: String(values[0]),
        project_id: String(values[1]),
        actor_pseudonym: String(values[3]),
        before_hash: String(values[4]),
        after_hash: String(values[5]),
        reason: String(values[6]),
        created_at: Number(values[7]),
      });
      return this.ok(null, 1);
    }
    if (/FROM provider_routing_audit WHERE project_id = \?1/i.test(norm)) {
      const rows = this.providerRoutingAudit
        .filter((row) => row.project_id === String(values[0]))
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(0, Number(values[1]));
      return this.okResults(rows);
    }
    // ---- Stage 4: experiments / observations / outcomes / audit ----------
    const stage4 = this.stage4Statement(sql, values);
    if (stage4 !== null) return stage4;

    // ---- Stage 5: adaptive routing ----------------------------------------
    const stage5 = this.stage5Statement(sql, values);
    if (stage5 !== null) return stage5;

    if (/FROM policies WHERE project_id = \?1 AND version = \?2/i.test(norm)) {
      const row = this.policies.get(`${String(values[0])}:${String(values[1])}`);
      if (row === undefined) return this.ok(null);
      return this.ok({
        version: row.version,
        status: row.status,
        doc_hash: row.doc_hash,
        document: row.document,
        created_at: row.created_at,
        accepted_at: row.accepted_at,
        created_by_key_id: row.created_by_key_id ?? null,
        create_reason: row.create_reason ?? null,
      });
    }
    if (/FROM policies WHERE project_id = \?1 ORDER BY created_at DESC/i.test(norm)) {
      const projectId = String(values[0]);
      const limit = Number(values[1]);
      const offset = Number(values[2]);
      const rows = [...this.policies.values()]
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(offset, offset + limit)
        .map((row) => ({
          version: row.version,
          status: row.status,
          doc_hash: row.doc_hash,
          created_at: row.created_at,
          accepted_at: row.accepted_at,
          created_by_key_id: row.created_by_key_id ?? null,
          create_reason: row.create_reason ?? null,
        }));
      return this.okResults(rows);
    }
    if (/UPDATE policies SET status = 'accepted'/i.test(norm)) {
      const [, version, nowMs, requireStatus] = values;
      const row = this.policies.get(`${String(values[0])}:${String(version)}`);
      const auditId = String(values[4]);
      if (
        row === undefined ||
        row.status !== String(requireStatus) ||
        !this.audit.some((event) => event.id === auditId)
      ) {
        return this.ok(null, 0);
      }
      row.status = "accepted";
      row.accepted_at = Number(nowMs);
      return this.ok(null, 1);
    }
    if (/UPDATE policies SET status = 'retired'/i.test(norm)) {
      const [projectId, version] = [String(values[0]), String(values[1])];
      const auditId = String(values[2]);
      if (!this.audit.some((event) => event.id === auditId)) {
        return this.ok(null, 0);
      }
      let changes = 0;
      for (const row of this.policies.values()) {
        if (row.project_id === projectId && row.status === "accepted" && row.version !== version) {
          row.status = "retired";
          changes += 1;
        }
      }
      return this.ok(null, changes);
    }
    if (/INSERT INTO policies/i.test(norm)) {
      const [id, projectId, version, document, docHash, createdByKeyId, createReason, createdAt] =
        values;
      this.policies.set(`${String(projectId)}:${String(version)}`, {
        id: String(id),
        project_id: String(projectId),
        version: String(version),
        status: "draft",
        document: String(document),
        doc_hash: String(docHash),
        created_at: Number(createdAt),
        accepted_at: null,
        created_by_key_id: asStringOrNull(createdByKeyId),
        create_reason: asStringOrNull(createReason),
      });
      return this.ok({ success: true });
    }
    if (/FROM policies/i.test(norm)) {
      const projectId = String(values[0]);
      const accepted = [...this.policies.values()]
        .filter((row) => row.project_id === projectId && row.status === "accepted")
        .sort((a, b) => (b.accepted_at ?? 0) - (a.accepted_at ?? 0) || b.created_at - a.created_at);
      const row = accepted[0];
      if (row === undefined) return this.ok(null);
      return this.ok({ version: row.version, doc_hash: row.doc_hash, document: row.document });
    }
    throw new Error(`FakeD1: unmapped SQL: ${sql}`);
  }

  /** Stage-4 statement handling; returns null when the SQL is not Stage 4. */
  private stage4Statement(sql: string, values: unknown[]): BoundStatement | null {
    const norm = sql.replace(/\s+/g, " ");
    // Guarded audit inserts (transactional transitions). The EXISTS guard
    // is evaluated against the current fake state, exactly like D1
    // evaluates it inside the batch's snapshot.
    if (/INSERT INTO audit_events/i.test(norm) && /state = 'draft'/i.test(norm)) {
      const experiment = this.experiments.get(String(values[11]));
      const projectId = String(values[12]);
      const running = [...this.experiments.values()].some(
        (row) => row.project_id === projectId && row.state === "running",
      );
      if (
        experiment !== undefined &&
        experiment.project_id === projectId &&
        experiment.state === "draft" &&
        !running
      ) {
        this.pushAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/INSERT INTO audit_events/i.test(norm) && /state = 'running'/i.test(norm)) {
      const experiment = this.experiments.get(String(values[11]));
      if (experiment !== undefined && experiment.state === "running") {
        this.pushAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/INSERT INTO audit_events/i.test(norm) && /FROM policies/i.test(norm)) {
      const target = this.policies.get(`${String(values[11])}:${String(values[12])}`);
      if (target !== undefined && target.status === String(values[13])) {
        this.pushAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/INSERT INTO audit_events/i.test(norm)) {
      this.pushAudit(values);
      return this.ok({ success: true });
    }
    if (/UPDATE experiments SET state = 'running'/i.test(norm)) {
      const experiment = this.experiments.get(String(values[0]));
      const projectId = String(values[2]);
      const running = [...this.experiments.values()].some(
        (row) => row.project_id === projectId && row.state === "running",
      );
      if (
        experiment === undefined ||
        experiment.project_id !== projectId ||
        experiment.state !== "draft" ||
        running
      ) return this.ok(null, 0);
      experiment.state = "running";
      experiment.started_at = Number(values[1]);
      experiment.updated_at = Number(values[1]);
      return this.ok(null, 1);
    }
    if (/UPDATE experiments SET state = \?2/i.test(norm)) {
      const experiment = this.experiments.get(String(values[0]));
      if (experiment === undefined || experiment.state !== "running") return this.ok(null, 0);
      experiment.state = String(values[1]) as FakeExperimentRow["state"];
      experiment.stopped_at = Number(values[2]);
      experiment.stopped_reason = String(values[3]);
      experiment.updated_at = Number(values[2]);
      return this.ok(null, 1);
    }
    if (/INSERT INTO experiments/i.test(norm)) {
      const [id, projectId, pool, name, state, scope, controlSelector, tpv, tph, bps, guardrails, cbk, createdAt] =
        values;
      this.experiments.set(String(id), {
        id: String(id),
        project_id: String(projectId),
        pool: String(pool),
        name: String(name),
        state: String(state) as FakeExperimentRow["state"],
        scope: String(scope) as FakeExperimentRow["scope"],
        control_selector: String(controlSelector),
        treatment_policy_version: String(tpv),
        treatment_policy_hash: String(tph),
        allocation_bps: Number(bps),
        guardrails: String(guardrails),
        created_by_key_id: asStringOrNull(cbk),
        created_at: Number(createdAt),
        started_at: null,
        stopped_at: null,
        stopped_reason: null,
        updated_at: Number(createdAt),
      });
      return this.ok({ success: true });
    }
    if (/INSERT INTO experiment_observations/i.test(norm)) {
      if (this.failObservations) {
        return {
          first: async <U>() => null as U | null,
          all: async <U>() => ({ results: [] as U[] }),
          run: async () => Promise.reject(new Error("observation write unavailable")),
        };
      }
      const [experimentId, requestId] = [String(values[0]), String(values[1])];
      const key = `${experimentId}:${requestId}`;
      if (!this.observations.has(key)) {
        this.observations.set(key, {
          experiment_id: experimentId,
          request_id: requestId,
          project_id: String(values[2]),
          pool: String(values[3]),
          cohort: String(values[4]) as FakeObservationRow["cohort"],
          policy_version: String(values[5]),
          model_alias: String(values[6]),
          task_class: String(values[7]),
          success: Number(values[8]),
          error_code: asStringOrNull(values[9]),
          duration_ms: Number(values[10]),
          estimated_microusd: Number(values[11]),
          created_at: Number(values[12]),
        });
      }
      return this.ok({ success: true });
    }
    if (/SELECT experiment_id, cohort FROM experiment_observations/i.test(norm)) {
      const [projectId, requestId] = [String(values[0]), String(values[1])];
      const rows = [...this.observations.values()]
        .filter((row) => row.project_id === projectId && row.request_id === requestId)
        .sort((a, b) => b.created_at - a.created_at || b.experiment_id.localeCompare(a.experiment_id));
      const row = rows[0];
      if (row === undefined) return this.ok(null);
      return this.ok({ experiment_id: row.experiment_id, cohort: row.cohort });
    }
    if (/FROM experiment_observations WHERE experiment_id = \?1 GROUP BY cohort/i.test(norm)) {
      const experimentId = String(values[0]);
      const rows = [...this.observations.values()].filter(
        (row) => row.experiment_id === experimentId,
      );
      const cohorts = ["control", "treatment"] as const;
      const out = cohorts
        .map((cohort) => {
          const subset = rows.filter((row) => row.cohort === cohort);
          return subset.length === 0
            ? null
            : {
                cohort,
                n: subset.length,
                errors: subset.filter((row) => row.success === 0).length,
                spend_microusd: subset.reduce((sum, row) => sum + row.estimated_microusd, 0),
              };
        })
        .filter((row) => row !== null);
      return this.okResults(out);
    }
    if (/SELECT duration_ms FROM experiment_observations/i.test(norm)) {
      const [experimentId, cohort, offset] = [String(values[0]), String(values[1]), Number(values[2])];
      const durations = [...this.observations.values()]
        .filter((row) => row.experiment_id === experimentId && row.cohort === cohort)
        .map((row) => row.duration_ms)
        .sort((a, b) => a - b);
      const value = durations[offset];
      return this.ok(value === undefined ? null : { duration_ms: value });
    }
    if (/INSERT INTO outcomes/i.test(norm)) {
      const projectId = String(values[1]);
      const requestId = String(values[2]);
      const signalType = String(values[5]);
      const idemKeyStr = typeof values[8] === "string" ? values[8] : null;
      const conflictByKey = this.outcomes.get(`${projectId}:${requestId}:${signalType}`);
      const conflictByIdem =
        idemKeyStr !== null
          ? [...this.outcomes.values()].some(
              (row) => row.project_id === projectId && row.idempotency_key === idemKeyStr,
            )
          : false;
      if (conflictByKey !== undefined || conflictByIdem) {
        return this.ok(null);
      }
      this.outcomes.set(`${projectId}:${requestId}:${signalType}`, {
        id: String(values[0]),
        project_id: projectId,
        request_id: requestId,
        experiment_id: String(values[3]),
        cohort: String(values[4]) as FakeOutcomeRow["cohort"],
        signal_type: signalType,
        reward: Number(values[6]),
        validator_version: String(values[7]),
        idempotency_key: idemKeyStr,
        created_at: Number(values[9]),
      });
      return this.ok({ id: String(values[0]) });
    }
    if (/FROM outcomes WHERE experiment_id = \?1 GROUP BY cohort/i.test(norm)) {
      const experimentId = String(values[0]);
      const rows = [...this.outcomes.values()].filter((row) => row.experiment_id === experimentId);
      const cohorts = ["control", "treatment"] as const;
      const out = cohorts
        .map((cohort) => {
          const subset = rows.filter((row) => row.cohort === cohort);
          return subset.length === 0
            ? null
            : {
                cohort,
                n: subset.length,
                mean_reward:
                  subset.reduce((sum, row) => sum + row.reward, 0) / subset.length,
              };
        })
        .filter((row) => row !== null);
      return this.okResults(out);
    }
    if (/SELECT request_id, signal_type, reward, validator_version FROM outcomes/i.test(norm) && /signal_type = \?3/i.test(norm)) {
      const row = this.outcomes.get(`${String(values[0])}:${String(values[1])}:${String(values[2])}`);
      if (row === undefined) return this.ok(null);
      return this.ok({
        request_id: row.request_id,
        signal_type: row.signal_type,
        reward: row.reward,
        validator_version: row.validator_version,
      });
    }
    if (/SELECT request_id, signal_type, reward, validator_version FROM outcomes/i.test(norm)) {
      const row = [...this.outcomes.values()].find(
        (candidate) =>
          candidate.project_id === String(values[0]) &&
          candidate.idempotency_key === String(values[1]),
      );
      if (row === undefined) return this.ok(null);
      return this.ok({
        request_id: row.request_id,
        signal_type: row.signal_type,
        reward: row.reward,
        validator_version: row.validator_version,
      });
    }
    if (/FROM audit_events WHERE project_id = \?1 AND created_at/i.test(norm)) {
      const [projectId, before, limit] = [String(values[0]), Number(values[1]), Number(values[2])];
      const rows = this.audit
        .filter((row) => row.project_id === projectId && row.created_at < before)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, limit);
      return this.okResults(rows);
    }
    if (/FROM audit_events WHERE project_id = \?1/i.test(norm)) {
      const [projectId, limit] = [String(values[0]), Number(values[1])];
      const rows = this.audit
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, limit);
      return this.okResults(rows);
    }
    if (/SELECT id, created_at FROM experiments WHERE state = 'running'/i.test(norm)) {
      const [limit, afterCreatedAt, afterId] = [
        Number(values[0]),
        values[1] === null ? null : Number(values[1]),
        String(values[2]),
      ];
      const rows = [...this.experiments.values()]
        .filter(
          (row) =>
            row.state === "running" &&
            (afterCreatedAt === null ||
              row.created_at > afterCreatedAt ||
              (row.created_at === afterCreatedAt && row.id > afterId)),
        )
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((row) => ({ id: row.id, created_at: row.created_at }));
      return this.okResults(rows);
    }
    if (/FROM experiments WHERE project_id = \?1 AND pool = \?2 AND state = 'running'/i.test(norm)) {
      const row = [...this.experiments.values()].find(
        (candidate) =>
          candidate.project_id === String(values[0]) && candidate.pool === String(values[1]) && candidate.state === "running",
      );
      if (row === undefined) return this.ok(null);
      return this.ok(this.experimentColumns(row));
    }
    if (/FROM experiments WHERE id = \?1 LIMIT 1/i.test(norm)) {
      const row = this.experiments.get(String(values[0]));
      if (row === undefined) return this.ok(null);
      return this.ok(this.experimentColumns(row));
    }
    if (/FROM experiments WHERE project_id = \?1 ORDER BY created_at DESC/i.test(norm)) {
      const [projectId, limit] = [String(values[0]), Number(values[1])];
      const rows = [...this.experiments.values()]
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, limit)
        .map((row) => this.experimentColumns(row));
      return this.okResults(rows);
    }
    return null;
  }

  /** Stage-5 statement handling; returns null when the SQL is not Stage 5. */
  private stage5Statement(sql: string, values: unknown[]): BoundStatement | null {
    const norm = sql.replace(/\s+/g, " ");
    const num = (v: unknown): number => Number(v ?? 0);
    const str = (v: unknown): string => String(v);
    const auditExists = (id: string): boolean =>
      this.adaptiveAudit.some((row) => row.id === id);

    // ---- adaptive_config ----------------------------------------------------
    if (/FROM adaptive_config WHERE project_id = \?1 LIMIT 1/i.test(norm)) {
      const row = this.adaptiveConfig.get(str(values[0]));
      return row === undefined ? this.ok(null) : this.ok({ ...row });
    }
    if (/INSERT INTO adaptive_config/i.test(norm)) {
      const projectId = str(values[0]);
      const existing = this.adaptiveConfig.get(projectId);
      this.adaptiveConfig.set(projectId, {
        project_id: projectId,
        enabled: num(values[1]),
        min_train_samples: num(values[2]),
        min_holdout_samples: num(values[3]),
        quality_margin: num(values[4]),
        max_uncertainty: num(values[5]),
        holdout_bps: num(values[6]),
        exploration_bps: num(values[7]),
        drift_min_samples: num(values[8]),
        drift_max_quality_drop: num(values[9]),
        drift_max_error_delta: num(values[10]),
        required_cost_reduction_bps: num(values[11]),
        retention_days: num(values[12]),
        updated_by_key_id: typeof values[13] === "string" ? str(values[13]) : null,
        updated_at: num(values[14]),
        created_at: existing?.created_at ?? num(values[14]),
      });
      return this.ok({ success: true });
    }
    if (/SELECT project_id FROM adaptive_config/i.test(norm)) {
      const after = values[1] === null || values[1] === undefined ? null : str(values[1]);
      const rows = [...this.adaptiveConfig.values()]
        .filter((row) => row.enabled === 1 && (after === null || row.project_id > after))
        .sort((a, b) => (a.project_id < b.project_id ? -1 : 1))
        .slice(0, num(values[0]))
        .map((row) => ({ project_id: row.project_id }));
      return this.okResults(rows);
    }

    // ---- model_promotions ---------------------------------------------------
    if (/SELECT alias FROM model_promotions/i.test(norm) && /state = 'accepted'/i.test(norm)) {
      const projectId = str(values[0]);
      const aliases = values.slice(1).map(str);
      const rows = aliases
        .filter((alias) => {
          const row = this.promotions.get(`${projectId}:${alias}`);
          return row !== undefined && row.state === "accepted";
        })
        .map((alias) => ({ alias }));
      return this.okResults(rows);
    }
    if (/FROM model_promotions WHERE project_id = \?1 AND alias = \?2 LIMIT 1/i.test(norm)) {
      const row = this.promotions.get(`${str(values[0])}:${str(values[1])}`);
      return row === undefined ? this.ok(null) : this.ok({ ...row });
    }
    if (/FROM model_promotions WHERE project_id = \?1 ORDER BY accepted_at DESC/i.test(norm)) {
      const projectId = str(values[0]);
      const rows = [...this.promotions.values()]
        .filter((row) => row.project_id === projectId)
        .sort(
          (a, b) => b.accepted_at - a.accepted_at || (a.alias < b.alias ? -1 : 1),
        )
        .slice(num(values[2]), num(values[2]) + num(values[1]))
        .map((row) => ({ ...row }));
      return this.okResults(rows);
    }
    if (/INSERT INTO adaptive_audit_events/i.test(norm) && /FROM model_promotions/i.test(norm) && /NOT EXISTS/i.test(norm)) {
      // Promotion-accept guard: no currently accepted promotion for the alias.
      const row = this.promotions.get(`${str(values[11])}:${str(values[12])}`);
      if ((row === undefined || row.state !== "accepted") && !auditExists(str(values[0]))) {
        this.pushAdaptiveAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/INSERT INTO adaptive_audit_events/i.test(norm) && /FROM model_promotions/i.test(norm)) {
      // Promotion-retire guard: an accepted promotion exists.
      const row = this.promotions.get(`${str(values[11])}:${str(values[12])}`);
      if (row !== undefined && row.state === "accepted" && !auditExists(str(values[0]))) {
        this.pushAdaptiveAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/INSERT INTO model_promotions/i.test(norm)) {
      const key = `${str(values[1])}:${str(values[2])}`;
      const auditId = str(values[11]);
      const existing = this.promotions.get(key);
      if (!auditExists(auditId)) return this.ok(null, 0);
      if (existing !== undefined && existing.state !== "retired") return this.ok(null, 0);
      this.promotions.set(key, {
        id: str(values[0]),
        project_id: str(values[1]),
        alias: str(values[2]),
        state: "accepted",
        evidence_source: str(values[3]) as FakePromotionRow["evidence_source"],
        evidence_id: str(values[4]),
        evidence_hash: str(values[5]),
        evidence_sample_count: num(values[6]),
        accepted_by_key_id: typeof values[7] === "string" ? str(values[7]) : null,
        accepted_pseudonym: str(values[8]),
        accept_reason: str(values[9]),
        accepted_at: num(values[10]),
        retired_by_key_id: null,
        retired_pseudonym: null,
        retire_reason: null,
        retired_at: null,
        updated_at: num(values[10]),
      });
      return this.ok(null, 1);
    }
    if (/UPDATE model_promotions SET/i.test(norm) && /state = 'retired'/i.test(norm)) {
      const key = `${str(values[0])}:${str(values[1])}`;
      const row = this.promotions.get(key);
      if (row === undefined || row.state !== "accepted" || !auditExists(str(values[6]))) {
        return this.ok(null, 0);
      }
      row.state = "retired";
      row.retired_by_key_id = typeof values[2] === "string" ? str(values[2]) : null;
      row.retired_pseudonym = str(values[3]);
      row.retire_reason = str(values[4]);
      row.retired_at = num(values[5]);
      row.updated_at = num(values[5]);
      return this.ok(null, 1);
    }

    // ---- adaptive_runs ------------------------------------------------------
    if (/INSERT INTO adaptive_runs/i.test(norm)) {
      const id = str(values[0]);
      if (this.adaptiveRuns.has(id)) return this.ok(null, 0);
      this.adaptiveRuns.set(id, {
        id,
        project_id: str(values[1]),
        pool: str(values[2]) as FakeAdaptiveRunRow["pool"],
        source: str(values[3]) as FakeAdaptiveRunRow["source"],
        source_policy_version: str(values[4]),
        source_policy_hash: str(values[5]),
        state: "running",
        config_snapshot: str(values[6]),
        config_hash: str(values[7]),
        train_window_start: num(values[8]),
        train_window_end: num(values[9]),
        holdout_window_start: num(values[10]),
        holdout_window_end: num(values[11]),
        train_count: 0,
        holdout_count: 0,
        static_holdout_n: 0,
        learned_holdout_n: 0,
        static_quality_lcb: null,
        learned_quality_lcb: null,
        static_reward_mean: null,
        learned_reward_mean: null,
        static_error_rate: null,
        learned_error_rate: null,
        static_p95_latency_ms: null,
        learned_p95_latency_ms: null,
        static_cost_per_success_microusd: null,
        learned_cost_per_success_microusd: null,
        cost_reduction_bps: null,
        cost_components: '{"schema":1}',
        segment_count: 0,
        decision: "rejected",
        rejection_code: null,
        failure_code: null,
        draft_hash: null,
        created_at: num(values[12]),
        finished_at: null,
        updated_at: num(values[12]),
      });
      return this.ok(null, 1);
    }
    if (
      /INSERT INTO adaptive_audit_events/i.test(norm) &&
      /FROM adaptive_runs WHERE id = \?12 AND project_id = \?13 AND pool = \?14 AND state = 'running'/i.test(norm)
    ) {
      const run = this.adaptiveRuns.get(str(values[11]));
      if (run !== undefined && run.project_id === str(values[12]) && run.pool === str(values[13]) &&
          run.state === "running" && !auditExists(str(values[0]))) {
        this.pushAdaptiveAudit(values);
      }
      return this.ok({ success: true });
    }
    if (
      /INSERT INTO adaptive_audit_events/i.test(norm) &&
      /FROM adaptive_runs/i.test(norm) &&
      /state = 'eligible'/i.test(norm)
    ) {
      const run = this.adaptiveRuns.get(str(values[11]));
      const active = [...this.adaptiveDeployments.values()].some(
        (row) => row.project_id === str(values[12]) && row.state === "active",
      );
      if (
        run !== undefined &&
        run.pool === "all" &&
        run.state === "eligible" &&
        !active &&
        !auditExists(str(values[0]))
      ) {
        this.pushAdaptiveAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/FROM adaptive_runs WHERE project_id = \?1 AND id = \?2 LIMIT 1/i.test(norm)) {
      const row = this.adaptiveRuns.get(str(values[1]));
      return row === undefined || row.project_id !== str(values[0])
        ? this.ok(null)
        : this.ok({ ...row });
    }
    if (/FROM adaptive_runs WHERE project_id = \?1 ORDER BY created_at DESC/i.test(norm)) {
      const rows = [...this.adaptiveRuns.values()]
        .filter((row) => row.project_id === str(values[0]))
        .sort((a, b) => b.created_at - a.created_at || (a.id > b.id ? -1 : 1))
        .slice(0, num(values[1]))
        .map((row) => ({ ...row }));
      return this.okResults(rows);
    }
    if (/UPDATE adaptive_runs SET state = 'failed'/i.test(norm)) {
      const row = this.adaptiveRuns.get(str(values[1]));
      if (row === undefined || row.state !== "running") return this.ok(null, 0);
      row.state = "failed";
      row.decision = "rejected";
      row.failure_code = str(values[2]);
      row.finished_at = num(values[3]);
      row.updated_at = num(values[3]);
      return this.ok(null, 1);
    }
    if (
      /INSERT INTO adaptive_audit_events/i.test(norm) &&
      /FROM adaptive_runs/i.test(norm) &&
      /project_id = \?13/i.test(norm)
    ) {
      const run = this.adaptiveRuns.get(str(values[11]));
      if (
        run !== undefined &&
        run.project_id === str(values[12]) &&
        run.state === "running" &&
        !auditExists(str(values[0]))
      ) {
        this.pushAdaptiveAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/UPDATE adaptive_runs SET state = \?2/i.test(norm)) {
      const run = this.adaptiveRuns.get(str(values[0]));
      if (run === undefined || run.state !== "running" || !auditExists(str(values[23]))) {
        return this.ok(null, 0);
      }
      run.state = str(values[1]) as FakeAdaptiveRunRow["state"];
      run.decision = str(values[2]) as FakeAdaptiveRunRow["decision"];
      run.rejection_code = values[3] === null ? null : str(values[3]);
      run.draft_hash = values[4] === null ? null : str(values[4]);
      run.train_count = num(values[5]);
      run.holdout_count = num(values[6]);
      run.static_holdout_n = num(values[7]);
      run.learned_holdout_n = num(values[8]);
      run.static_quality_lcb = values[9] === null ? null : num(values[9]);
      run.learned_quality_lcb = values[10] === null ? null : num(values[10]);
      run.static_reward_mean = values[11] === null ? null : num(values[11]);
      run.learned_reward_mean = values[12] === null ? null : num(values[12]);
      run.static_error_rate = values[13] === null ? null : num(values[13]);
      run.learned_error_rate = values[14] === null ? null : num(values[14]);
      run.static_p95_latency_ms = values[15] === null ? null : num(values[15]);
      run.learned_p95_latency_ms = values[16] === null ? null : num(values[16]);
      run.static_cost_per_success_microusd = values[17] === null ? null : num(values[17]);
      run.learned_cost_per_success_microusd = values[18] === null ? null : num(values[18]);
      run.cost_reduction_bps = values[19] === null ? null : num(values[19]);
      run.cost_components = str(values[20]);
      run.segment_count = num(values[21]);
      run.finished_at = num(values[22]);
      run.updated_at = num(values[22]);
      return this.ok(null, 1);
    }

  // ---- adaptive_segment_routes -------------------------------------------
  if (/INSERT INTO adaptive_segment_routes/i.test(norm)) {
    const run = this.adaptiveRuns.get(str(values[0]));
    const auditId = values.length > 16 ? str(values[16]) : null;
    if (
      auditId !== null &&
      (!auditExists(auditId) || run === undefined || run.state !== "running")
    ) {
      return this.ok(null, 0);
    }
    const key = `${str(values[0])}:${str(values[1])}`;
      this.adaptiveSegments.set(key, {
        run_id: str(values[0]),
        segment_key: str(values[1]),
        selected_alias: str(values[2]),
        safe_alias: str(values[3]),
        exploration_alias: values[4] === null ? null : str(values[4]),
        samples_train: num(values[5]),
        reward_mean: values[6] === null ? null : num(values[6]),
        reward_lcb: values[7] === null ? null : num(values[7]),
        uncertainty: num(values[8]),
        success_rate: values[9] === null ? null : num(values[9]),
        error_rate: values[10] === null ? null : num(values[10]),
        p95_latency_ms: values[11] === null ? null : num(values[11]),
        cost_per_success_microusd: values[12] === null ? null : num(values[12]),
        total_cost_microusd: num(values[13]),
        confident: num(values[14]),
        created_at: num(values[15]),
      });
      return this.ok({ success: true });
    }
    if (
      /FROM adaptive_segment_routes WHERE run_id = \?1 AND segment_key = \?2 LIMIT 1/i.test(norm)
    ) {
      const row = this.adaptiveSegments.get(`${str(values[0])}:${str(values[1])}`);
      return row === undefined ? this.ok(null) : this.ok({ ...row });
    }
    if (/FROM adaptive_segment_routes WHERE run_id = \?1 ORDER BY segment_key ASC/i.test(norm)) {
      const limit = values.length > 1 ? num(values[1]) : 512;
      const rows = [...this.adaptiveSegments.values()]
        .filter((row) => row.run_id === str(values[0]))
        .sort((a, b) => (a.segment_key < b.segment_key ? -1 : 1))
        .slice(0, limit)
        .map((row) => ({ ...row }));
      return this.okResults(rows);
    }

    // ---- adaptive_deployments -----------------------------------------------
    if (
      /FROM adaptive_deployments WHERE project_id = \?1 AND state = 'active'/i.test(norm)
    ) {
      const row = this.adaptiveDeployments.get(str(values[0]));
      const run = row === undefined ? undefined : this.adaptiveRuns.get(row.run_id);
      return row === undefined || row.state !== "active" || run?.pool !== "all"
        ? this.ok(null)
        : this.ok({ ...row });
    }
    if (/FROM adaptive_deployments WHERE project_id = \?1 LIMIT 1/i.test(norm)) {
      const row = this.adaptiveDeployments.get(str(values[0]));
      return row === undefined ? this.ok(null) : this.ok({ ...row });
    }
    if (
      /INSERT INTO adaptive_audit_events/i.test(norm) &&
      /FROM adaptive_deployments/i.test(norm) &&
      /state = 'active'/i.test(norm)
    ) {
      const active = [...this.adaptiveDeployments.values()].some(
        (row) => row.project_id === str(values[11]) && row.state === "active",
      );
      if (active && !auditExists(str(values[0]))) {
        this.pushAdaptiveAudit(values);
      }
      return this.ok({ success: true });
    }
    if (/INSERT INTO adaptive_deployments/i.test(norm)) {
      const projectId = str(values[1]);
      const auditId = str(values[11]);
      const existing = this.adaptiveDeployments.get(projectId);
      if (!auditExists(auditId)) return this.ok(null, 0);
      if (existing !== undefined && existing.state === "active") return this.ok(null, 0);
      const row: FakeDeploymentRow = {
        id: str(values[0]),
        project_id: projectId,
        run_id: str(values[2]),
        state: "active",
        source_policy_version: str(values[3]),
        source_policy_hash: str(values[4]),
        previous_policy_version: str(values[5]),
        previous_policy_hash: str(values[6]),
        activated_by_key_id: typeof values[7] === "string" ? str(values[7]) : null,
        activated_pseudonym: str(values[8]),
        activation_reason: str(values[9]),
        activated_at: num(values[10]),
        reverted_by_key_id: null,
        reverted_pseudonym: null,
        revert_reason: null,
        reverted_at: null,
        updated_at: num(values[10]),
      };
      this.adaptiveDeployments.set(projectId, row);
      return this.ok(null, 1);
    }
    if (/UPDATE adaptive_deployments SET/i.test(norm) && /state = 'reverted'/i.test(norm)) {
      const row = this.adaptiveDeployments.get(str(values[0]));
      if (row === undefined || row.state !== "active" || !auditExists(str(values[5]))) {
        return this.ok(null, 0);
      }
      row.state = "reverted";
      row.reverted_by_key_id = typeof values[1] === "string" ? str(values[1]) : null;
      row.reverted_pseudonym = str(values[2]);
      row.revert_reason = str(values[3]);
      row.reverted_at = num(values[4]);
      row.updated_at = num(values[4]);
      return this.ok(null, 1);
    }
    if (/FROM adaptive_deployments WHERE state = 'active'/i.test(norm)) {
      const afterProject = values[1] === null || values[1] === undefined ? null : str(values[1]);
      const afterId = str(values[2] ?? "");
      const rows = [...this.adaptiveDeployments.values()]
        .filter(
          (row) =>
            row.state === "active" &&
            (afterProject === null ||
              row.project_id > afterProject ||
              (row.project_id === afterProject && row.id > afterId)),
        )
        .sort((a, b) => (a.project_id < b.project_id ? -1 : a.project_id > b.project_id ? 1 : a.id < b.id ? -1 : 1))
        .slice(0, num(values[0]))
        .map((row) => ({
          id: row.id,
          project_id: row.project_id,
          activated_at: row.activated_at,
        }));
      return this.okResults(rows);
    }

    // ---- adaptive_observations ---------------------------------------------
    if (/INSERT INTO adaptive_observations/i.test(norm)) {
      if (this.failAdaptiveObservations) {
        return {
          first: async <U>() => null as U | null,
          all: async <U>() => ({ results: [] as U[] }),
          run: async () => Promise.reject(new Error("adaptive observation write unavailable")),
        };
      }
      const key = `${str(values[0])}:${str(values[1])}`;
      if (!this.adaptiveObservations.has(key)) {
        this.adaptiveObservations.set(key, {
          project_id: str(values[0]),
          pool: str(values[16]) as FakeAdaptiveObservationRow["pool"],
          request_id: str(values[1]),
          run_id: str(values[2]),
          deployment_id: str(values[3]),
          segment_key: str(values[4]),
          cohort: str(values[5]) as FakeAdaptiveObservationRow["cohort"],
          policy_version: str(values[6]),
          model_alias: str(values[7]),
          task_class: str(values[8]),
          success: num(values[9]),
          error_code: values[10] === null ? null : str(values[10]),
          duration_ms: num(values[11]),
        total_microusd: num(values[12]),
        cost_components: str(values[13]),
        adaptive_split_key: str(values[14]),
        created_at: num(values[15]),
        });
      }
      return this.ok({ success: true });
    }
    if (
      /SELECT a.run_id, a.cohort, a.pool FROM adaptive_observations/i.test(norm) &&
      /request_id = \?2/i.test(norm)
    ) {
      const row = this.adaptiveObservations.get(`${str(values[0])}:${str(values[1])}`);
      const run = row === undefined ? undefined : this.adaptiveRuns.get(row.run_id);
      return row === undefined || run === undefined || run.project_id !== row.project_id || run.pool !== row.pool
        ? this.ok(null)
        : this.ok({ run_id: row.run_id, cohort: row.cohort, pool: row.pool });
    }
  if (/FROM adaptive_observations a JOIN adaptive_runs r/i.test(norm) && /a.project_id = \?1/i.test(norm)) {
    const [projectId, afterCreatedAt, afterRequestId, to, limit, pool] = [
      str(values[0]),
      num(values[1]),
      str(values[2]),
      num(values[3]),
      num(values[4]),
      str(values[5]),
    ];
    const rows = [...this.adaptiveObservations.values()]
      .filter(
        (row) =>
          row.project_id === projectId &&
          row.pool === pool &&
          this.adaptiveRuns.get(row.run_id)?.pool === row.pool &&
          (row.created_at > afterCreatedAt ||
            (row.created_at === afterCreatedAt && row.request_id > afterRequestId)) &&
          row.created_at < to,
      )
        .sort((a, b) => a.created_at - b.created_at || (a.request_id < b.request_id ? -1 : 1))
        .slice(0, limit)
        .map((row) => {
          const rewards = [...this.adaptiveOutcomes.values()]
            .filter(
              (outcome) =>
                outcome.project_id === projectId &&
                outcome.request_id === row.request_id &&
                outcome.run_id === row.run_id &&
                outcome.pool === row.pool &&
                outcome.created_at < to,
            )
            .map((outcome) => outcome.reward);
          return {
            request_id: row.request_id,
            segment_key: row.segment_key,
            cohort: row.cohort,
            model_alias: row.model_alias,
            success: row.success,
            duration_ms: row.duration_ms,
          total_microusd: row.total_microusd,
          adaptive_split_key: row.adaptive_split_key ?? `fake:${row.created_at}:${row.request_id}`,
          created_at: row.created_at,
            reward: rewards.length === 0 ? null : rewards.reduce((s, r) => s + r, 0) / rewards.length,
          };
        });
      return this.okResults(rows);
    }
    if (
      /FROM adaptive_observations a JOIN adaptive_runs r/i.test(norm) &&
      /deployment_id = \?1/i.test(norm) &&
      /COUNT\(\*\)/i.test(norm)
    ) {
      const deploymentId = str(values[0]);
      const activatedAt = num(values[1]);
      const pool = str(values[2]);
      const cohorts = values.slice(3).map(str);
      const rows = [...this.adaptiveObservations.values()].filter(
        (row) =>
          row.deployment_id === deploymentId &&
          row.pool === pool &&
          this.adaptiveRuns.get(row.run_id)?.pool === row.pool &&
          row.created_at >= activatedAt &&
          cohorts.includes(row.cohort),
      );
      return this.ok({
        n: rows.length,
        successes: rows.filter((row) => row.success === 1).length,
      });
    }
    if (
      /SELECT a.duration_ms FROM adaptive_observations a/i.test(norm) &&
      /deployment_id = \?1/i.test(norm)
    ) {
      const deploymentId = str(values[0]);
      const activatedAt = num(values[1]);
      const pool = str(values[2]);
      const cohorts = values.slice(3, values.length - 1).map(str);
      const offset = num(values[values.length - 1]);
      const durations = [...this.adaptiveObservations.values()]
        .filter(
          (row) =>
            row.deployment_id === deploymentId &&
            row.pool === pool &&
            this.adaptiveRuns.get(row.run_id)?.pool === row.pool &&
            row.created_at >= activatedAt &&
            cohorts.includes(row.cohort),
        )
        .map((row) => row.duration_ms)
        .sort((a, b) => a - b);
      const value = durations[offset];
      return this.ok(value === undefined ? null : { duration_ms: value });
    }
  if (/DELETE FROM adaptive_observations/i.test(norm)) {
    const projectId = str(values[0]);
    const cutoff = num(values[1]);
    let changes = 0;
    for (const [key, row] of this.adaptiveObservations) {
      if (row.project_id === projectId && row.created_at < cutoff) {
          this.adaptiveObservations.delete(key);
          changes += 1;
        }
      }
      return this.ok(null, changes);
    }

    // ---- adaptive_outcomes --------------------------------------------------
    if (/INSERT INTO adaptive_outcomes/i.test(norm)) {
      const projectId = str(values[1]);
      const requestId = str(values[2]);
      const signalType = str(values[5]);
      const pool = str(values[10]) as FakeAdaptiveOutcomeRow["pool"];
      const observation = this.adaptiveObservations.get(`${projectId}:${requestId}`);
      const run = observation === undefined ? undefined : this.adaptiveRuns.get(observation.run_id);
      if (observation === undefined || run === undefined || observation.run_id !== str(values[3]) ||
          observation.cohort !== str(values[4]) || observation.pool !== pool || run.pool !== pool || run.project_id !== projectId) {
        return this.ok(null);
      }
      const idemKey = typeof values[8] === "string" ? str(values[8]) : null;
      const conflictByKey = this.adaptiveOutcomes.get(`${projectId}:${requestId}:${signalType}`);
      const conflictByIdem =
        idemKey !== null
          ? [...this.adaptiveOutcomes.values()].some(
              (row) => row.project_id === projectId && row.idempotency_key === idemKey,
            )
          : false;
      if (conflictByKey !== undefined || conflictByIdem) return this.ok(null);
      this.adaptiveOutcomes.set(`${projectId}:${requestId}:${signalType}`, {
        id: str(values[0]),
        project_id: projectId,
        pool,
        request_id: requestId,
        run_id: str(values[3]),
        cohort: str(values[4]) as FakeAdaptiveOutcomeRow["cohort"],
        signal_type: signalType,
        reward: num(values[6]),
        validator_version: str(values[7]),
        idempotency_key: idemKey,
        created_at: num(values[9]),
      });
      return this.ok({ id: str(values[0]) });
    }
    if (
      /FROM adaptive_outcomes/i.test(norm) &&
      /request_id = \?2 AND signal_type = \?3/i.test(norm)
    ) {
      const row = this.adaptiveOutcomes.get(`${str(values[0])}:${str(values[1])}:${str(values[2])}`);
      if (row === undefined) return this.ok(null);
      return this.ok({
        request_id: row.request_id,
        pool: row.pool,
        run_id: row.run_id,
        cohort: row.cohort,
        signal_type: row.signal_type,
        reward: row.reward,
        validator_version: row.validator_version,
      });
    }
    if (/FROM adaptive_outcomes/i.test(norm) && /idempotency_key = \?2/i.test(norm)) {
      const row = [...this.adaptiveOutcomes.values()].find(
        (candidate) =>
          candidate.project_id === str(values[0]) &&
          candidate.idempotency_key === str(values[1]),
      );
      if (row === undefined) return this.ok(null);
      return this.ok({
        request_id: row.request_id,
        pool: row.pool,
        run_id: row.run_id,
        cohort: row.cohort,
        signal_type: row.signal_type,
        reward: row.reward,
        validator_version: row.validator_version,
      });
    }
  if (/DELETE FROM adaptive_outcomes/i.test(norm)) {
    const projectId = str(values[0]);
    const cutoff = num(values[1]);
    let changes = 0;
    for (const [key, row] of this.adaptiveOutcomes) {
      if (row.project_id === projectId && row.created_at < cutoff) {
          this.adaptiveOutcomes.delete(key);
          changes += 1;
        }
      }
      return this.ok(null, changes);
    }

    // ---- adaptive_audit_events ----------------------------------------------
    if (/INSERT INTO adaptive_audit_events/i.test(norm) && /ON CONFLICT\(id\) DO NOTHING/i.test(norm)) {
      if (!auditExists(str(values[0]))) this.pushAdaptiveAudit(values);
      return this.ok({ success: true });
    }
    if (/FROM adaptive_audit_events WHERE project_id = \?1 AND \(created_at/i.test(norm)) {
      const [projectId, before, beforeId, limit] = [
        str(values[0]),
        num(values[1]),
        str(values[2]),
        num(values[3]),
      ];
      const rows = this.adaptiveAudit
        .filter(
          (row) =>
            row.project_id === projectId &&
            (row.created_at < before || (row.created_at === before && row.id < beforeId)),
        )
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(0, limit)
        .map((row) => ({ ...row }));
      return this.okResults(rows);
    }
    if (/FROM adaptive_audit_events WHERE project_id = \?1/i.test(norm)) {
      const [projectId, limit] = [str(values[0]), num(values[1])];
      const rows = this.adaptiveAudit
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(0, limit)
        .map((row) => ({ ...row }));
      return this.okResults(rows);
    }

    // ---- Stage-5 evidence helpers -------------------------------------------
  if (/SELECT allowed_models FROM projects/i.test(norm)) {
      const project = this.projects.get(str(values[0]));
      return project === undefined ? this.ok(null) : this.ok({ allowed_models: project.allowed_models });
    }
    if (/FROM experiments WHERE project_id = \?1 AND pool = \?2 AND state = 'completed'/i.test(norm)) {
      const rows = [...this.experiments.values()]
        .filter((row) => row.project_id === str(values[0]) && row.pool === str(values[1]) && row.state === "completed")
        .slice(0, 100)
        .map((row) => ({ id: row.id }));
      return this.okResults(rows);
    }
    if (/SELECT id, project_id, pool, state FROM experiments/i.test(norm)) {
      const row = this.experiments.get(str(values[0]));
      return row === undefined || row.project_id !== str(values[1])
        ? this.ok(null)
        : this.ok({ id: row.id, project_id: row.project_id, pool: row.pool ?? "all", state: row.state });
    }
    if (
      /COUNT\(\*\) AS n FROM experiment_observations/i.test(norm) &&
      /cohort = 'treatment' AND model_alias = \?2/i.test(norm)
    ) {
      const rows = [...this.observations.values()].filter(
        (row) =>
          row.experiment_id === str(values[0]) &&
          row.cohort === "treatment" &&
          row.model_alias === str(values[1]) &&
          row.pool === str(values[2]),
      );
      return this.ok({ n: rows.length });
    }
    if (/SUM\(CASE WHEN cohort = 'treatment' AND model_alias = \?2/i.test(norm)) {
      const rows = [...this.observations.values()].filter(
        (row) => row.experiment_id === str(values[0]) && row.pool === str(values[2]),
      );
      return this.ok({
        treatment: rows.filter((row) => row.cohort === "treatment" && row.model_alias === str(values[1])).length,
        control: rows.filter((row) => row.cohort === "control").length,
      });
    }
    if (/SELECT shadow_job_id, project_id, request_id, task_class, primary_alias/i.test(norm) && /FROM evaluations WHERE project_id=\?1 AND shadow_alias=\?2/i.test(norm)) {
      const rows = [...this.evaluations.values()]
        .filter((row) => row.project_id === str(values[0]) && row.shadow_alias === str(values[1]) && row.created_at >= num(values[2]))
        .map((row) => ({
          shadow_job_id: `job-${row.created_at}`,
          project_id: row.project_id,
          request_id: `req-${row.created_at}`,
          task_class: "general-generation",
          primary_alias: "glm-5.3",
          shadow_alias: row.shadow_alias,
          policy_version: "v3",
          catalog_version: "catalog-3",
          validator_version: "shadow-validator-1",
          primary_valid: 1,
          shadow_valid: row.shadow_valid,
          shadow_latency_ms: row.shadow_latency_ms,
          provider_status: 200,
          failure_code: null,
          estimated_microusd: row.estimated_microusd,
          primary_estimated_microusd: row.estimated_microusd,
          actual_microusd: null,
          primary_cache_status: "skip",
          shadow_cache_status: "skip",
          content_captured: 0,
          created_at: row.created_at,
        }));
      return this.okResults(rows);
    }
    if (/FROM evaluations WHERE project_id = \?1 AND shadow_alias = \?2/i.test(norm)) {
      const rows = [...this.evaluations.values()].filter(
        (row) => row.project_id === str(values[0]) && row.shadow_alias === str(values[1]),
      );
      if (rows.length === 0) return this.ok({ n: 0, valid: null, mean_latency: null, mean_cost: null });
      return this.ok({
        n: rows.length,
        valid: rows.filter((row) => row.shadow_valid === 1).length,
        mean_latency: rows.reduce((s, r) => s + r.shadow_latency_ms, 0) / rows.length,
        mean_cost: rows.reduce((s, r) => s + r.estimated_microusd, 0) / rows.length,
      });
    }
    if (/FROM experiment_observations e WHERE e.experiment_id = \?1 AND e.pool = \?6/i.test(norm)) {
      const experimentId = str(values[0]);
      const afterCreatedAt = num(values[1]);
      const afterRequestId = str(values[2]);
      const nowMs = num(values[3]);
      const limit = num(values[4]);
      const pool = str(values[5]);
      const rows = [...this.observations.values()]
        .filter((row) => row.experiment_id === experimentId && row.pool === pool &&
          (row.created_at > afterCreatedAt || (row.created_at === afterCreatedAt && row.request_id > afterRequestId)) &&
          row.created_at < nowMs)
        .sort((a, b) => a.created_at - b.created_at || (a.request_id < b.request_id ? -1 : 1))
        .slice(0, limit)
        .map((row) => {
          const rewards = [...this.outcomes.values()]
            .filter(
              (outcome) =>
                outcome.project_id === row.project_id &&
                outcome.request_id === row.request_id &&
                outcome.experiment_id === row.experiment_id &&
                outcome.created_at < nowMs,
            )
            .map((outcome) => outcome.reward);
          return {
            request_id: row.request_id,
            cohort: row.cohort,
            model_alias: row.model_alias,
            task_class: row.task_class,
            success: row.success,
            duration_ms: row.duration_ms,
            estimated_microusd: row.estimated_microusd,
            created_at: row.created_at,
            adaptive_split_key:
              row.adaptive_split_key ?? `fake:${row.created_at}:${row.request_id}`,
            reward:
              rewards.length === 0
                ? null
                : rewards.reduce((sum, reward) => sum + reward, 0) / rewards.length,
          };
        });
      return this.okResults(rows);
    }
    if (/SELECT project_id, retention_days FROM adaptive_config/i.test(norm)) {
      const after = values[1] === null || values[1] === undefined ? null : str(values[1]);
      const rows = [...this.adaptiveConfig.values()]
        .filter((row) => after === null || row.project_id > after)
        .sort((a, b) => (a.project_id < b.project_id ? -1 : 1))
        .slice(0, num(values[0]))
        .map((row) => ({ project_id: row.project_id, retention_days: row.retention_days }));
      return this.okResults(rows);
    }
    return null;
  }

  private pushAdaptiveAudit(values: unknown[]): void {
    this.adaptiveAudit.push({
      id: String(values[0]),
      project_id: String(values[1]),
      actor_key_id: asStringOrNull(values[2]),
      actor_pseudonym: String(values[3]),
      action: String(values[4]),
      target_type: String(values[5]),
      target_id: String(values[6]),
      before_hash: asStringOrNull(values[7]),
      after_hash: asStringOrNull(values[8]),
      reason: String(values[9]),
      created_at: Number(values[10]),
    });
  }

  private experimentColumns(row: FakeExperimentRow): Record<string, unknown> {
    return {
      id: row.id,
      project_id: row.project_id,
      pool: row.pool,
      name: row.name,
      state: row.state,
      scope: row.scope,
      control_selector: row.control_selector,
      treatment_policy_version: row.treatment_policy_version,
      treatment_policy_hash: row.treatment_policy_hash,
      allocation_bps: row.allocation_bps,
      guardrails: row.guardrails,
      created_by_key_id: row.created_by_key_id,
      created_at: row.created_at,
      started_at: row.started_at,
      stopped_at: row.stopped_at,
      stopped_reason: row.stopped_reason,
      updated_at: row.updated_at,
    };
  }

  private pushAudit(values: unknown[]): void {
    this.audit.push({
      id: String(values[0]),
      project_id: String(values[1]),
      actor_key_id: asStringOrNull(values[2]),
      actor_pseudonym: String(values[3]),
      action: String(values[4]),
      target_type: String(values[5]),
      target_id: String(values[6]),
      before_hash: asStringOrNull(values[7]),
      after_hash: asStringOrNull(values[8]),
      reason: String(values[9]),
      created_at: Number(values[10]),
    });
  }

  private ok<T>(row: T | null, changes = 0): BoundStatement {
    return {
      first: async <U>() => (row as U | null),
      all: async <U>() => ({ results: row === null ? [] : [row as U] }),
      run: async () => ({ success: true, meta: { changes } }),
    };
  }

  private okResults<T>(rows: T[]): BoundStatement {
    const captured = [...rows];
    return {
      first: async <U>() => {
        const value: unknown = captured[captured.length - 1];
        return captured.length === 0 ? null : (value as U);
      },
      all: async <U>() => {
        const values: unknown = captured;
        return { results: values as U[] };
      },
      run: async () => ({ success: true, meta: { changes: captured.length } }),
    };
  }
}

interface FakeKVEntry {
  value: string;
  expiresAtMs: number | null;
}

/**
 * In-memory KV namespace with real TTL semantics against a mutable
 * clock — affinity and policy snapshots behave like production KV.
 */
export class FakeKV {
  private readonly storage = new Map<string, FakeKVEntry>();
  /** Mutable so tests can time-travel past TTLs. */
  nowMs: () => number = () => Date.now();

  async get(key: string): Promise<string | null> {
    const entry = this.storage.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAtMs !== null && entry.expiresAtMs <= this.nowMs()) {
      this.storage.delete(key);
      return null;
    }
    return entry.value;
  }

  async put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void> {
    const ttl = options?.expirationTtl;
    this.storage.set(key, {
      value,
      expiresAtMs: ttl === undefined ? null : this.nowMs() + ttl * 1000,
    });
  }

  async delete(key: string): Promise<void> {
    this.storage.delete(key);
  }

  /** Test inspection: raw entries regardless of TTL. */
  rawEntries(): ReadonlyMap<string, FakeKVEntry> {
    return this.storage;
  }
}

export function fakeKV(): FakeKV {
  return new FakeKV();
}

export class FakeQueue {
  readonly messages: ShadowQueueMessage[] = [];
  error: Error | null = null;
  pending: Promise<void> | null = null;

  async send(message: ShadowQueueMessage): Promise<void> {
    if (this.error !== null) throw this.error;
    if (this.pending !== null) await this.pending;
    this.messages.push(message);
  }
}

export class FakeR2 {
  readonly objects = new Map<string, Uint8Array>();

  async head(key: string): Promise<{ key: string } | null> {
    return this.objects.has(key) ? { key } : null;
  }

  async put(key: string, value: ArrayBuffer | ArrayBufferView | string | ReadableStream): Promise<void> {
    if (typeof value === "string") {
      this.objects.set(key, new TextEncoder().encode(value));
      return;
    }
    if (value instanceof ArrayBuffer) {
      this.objects.set(key, new Uint8Array(value.slice(0)));
      return;
    }
    if (ArrayBuffer.isView(value)) {
      this.objects.set(key, new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)));
      return;
    }
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, bytes);
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

export interface RecordedUpstreamCall {
  url: string;
  body: string;
  headers: Headers;
  opts: UpstreamDeadlineOptions;
  cacheControl: UpstreamCacheControl | undefined;
}

/**
 * Fake upstream provider adapter. Records every call and replays a
 * configurable behavior (Response, RouterError, or never-resolving
 * promise). Never touches the network.
 */
export class FakeUpstream implements ProviderAdapter {
  readonly name = "fake-upstream";
  readonly calls: RecordedUpstreamCall[] = [];
  behavior: (call: RecordedUpstreamCall) => Promise<Response> | Response = () =>
    new Response(JSON.stringify({ ok: true, fake: "completion" }), {
      headers: { "content-type": "application/json" },
    });

  async chat(req: UpstreamChatRequest, opts: UpstreamDeadlineOptions): Promise<Response> {
    const call: RecordedUpstreamCall = {
      url: `https://gateway.ai.cloudflare.com/v1/fake/openrouter/${req.upstreamModel}`,
      body: req.body,
      headers: new Headers({
        authorization: "Bearer fake-provider-key",
        "content-type": "application/json",
      }),
      opts,
      cacheControl: req.cacheControl,
    };
    this.calls.push(call);
    const res = await this.behavior(call);
    if (res.body === null) return res;
    // Mirror the real adapter: watchdog-wrapped, unbuffered body.
    const wrapped = attachStreamWatchdog(res.body as ReadableStream<Uint8Array>, {
      firstByteTimeoutMs: opts.firstByteTimeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      totalTimeoutMs: opts.totalTimeoutMs,
      onTimeout: () => undefined,
    });
    return new Response(wrapped, { status: res.status, headers: res.headers });
  }
}

-- Stage 5 bounded learned adaptive routing (ADR-0011).
--
-- D1 remains canonical. No existing table or CHECK is rebuilt or weakened;
-- Stage 5 appends its own constrained tables and its own append-only audit
-- trail (the Stage-4 audit CHECK enum stays untouched). Raw prompts,
-- completions, session ids, API keys, user identifiers, and free text are
-- never stored here (ADR-0005).

-- 1. Project adaptive configuration: disabled by default, fail-closed
--    bounds, safe selector pinned to the literal static baseline.
CREATE TABLE IF NOT EXISTS adaptive_config (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  -- The safe route is the literal static baseline selector; it cannot be
  -- renamed or removed (same convention as the Stage-4 control arm).
  safe_selector TEXT NOT NULL DEFAULT 'static:baseline'
    CHECK (safe_selector = 'static:baseline'),
  min_train_samples INTEGER NOT NULL DEFAULT 100
    CHECK (min_train_samples BETWEEN 20 AND 1000000),
  min_holdout_samples INTEGER NOT NULL DEFAULT 50
    CHECK (min_holdout_samples BETWEEN 20 AND 1000000),
  quality_margin REAL NOT NULL DEFAULT 0.05
    CHECK (quality_margin >= 0 AND quality_margin <= 1),
  max_uncertainty REAL NOT NULL DEFAULT 0.25
    CHECK (max_uncertainty >= 0 AND max_uncertainty <= 1),
  holdout_bps INTEGER NOT NULL DEFAULT 1000
    CHECK (holdout_bps BETWEEN 0 AND 9999),
  exploration_bps INTEGER NOT NULL DEFAULT 200
    CHECK (exploration_bps BETWEEN 0 AND 9999),
  drift_min_samples INTEGER NOT NULL DEFAULT 50
    CHECK (drift_min_samples BETWEEN 20 AND 1000000),
  drift_max_quality_drop REAL NOT NULL DEFAULT 0.05
    CHECK (drift_max_quality_drop >= 0 AND drift_max_quality_drop <= 1),
  drift_max_error_delta REAL NOT NULL DEFAULT 0.05
    CHECK (drift_max_error_delta >= 0 AND drift_max_error_delta <= 1),
  -- The >= 20% cost-per-successful-outcome reduction gate cannot be
  -- configured away: 2000 bps is both the default and the floor.
  required_cost_reduction_bps INTEGER NOT NULL DEFAULT 2000
    CHECK (required_cost_reduction_bps BETWEEN 2000 AND 10000),
  retention_days INTEGER NOT NULL DEFAULT 90
    CHECK (retention_days BETWEEN 7 AND 365),
  updated_by_key_id TEXT REFERENCES api_keys(id),
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- 2. Model promotions: a learned route may only name a currently accepted
--    promotion with validated Stage-3/Stage-4 evidence.
CREATE TABLE IF NOT EXISTS model_promotions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  alias TEXT NOT NULL CHECK (length(alias) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK (state IN ('accepted', 'retired')),
  evidence_source TEXT NOT NULL CHECK (evidence_source IN ('shadow_report', 'stage4_experiment')),
  evidence_id TEXT NOT NULL CHECK (length(evidence_id) BETWEEN 1 AND 128),
  evidence_hash TEXT NOT NULL CHECK (length(evidence_hash) = 64),
  evidence_sample_count INTEGER NOT NULL CHECK (evidence_sample_count >= 0),
  accepted_by_key_id TEXT REFERENCES api_keys(id),
  accepted_pseudonym TEXT NOT NULL,
  accept_reason TEXT NOT NULL CHECK (length(accept_reason) BETWEEN 1 AND 280),
  retired_by_key_id TEXT REFERENCES api_keys(id),
  retired_pseudonym TEXT,
  retire_reason TEXT CHECK (retire_reason IS NULL OR length(retire_reason) BETWEEN 1 AND 280),
  accepted_at INTEGER NOT NULL,
  retired_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, alias),
  CHECK (
    (state = 'accepted' AND retired_at IS NULL AND retired_pseudonym IS NULL AND retire_reason IS NULL) OR
    (state = 'retired' AND retired_at IS NOT NULL AND retired_pseudonym IS NOT NULL AND retire_reason IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_model_promotions_project_state
  ON model_promotions(project_id, state, alias);

-- 3. Adaptive training runs: opaque workflow/run ids, immutable config
--    snapshot, evidence windows, gate metrics, decision. The PK is the
--    Workflow instance id; the idempotent claim is INSERT .. ON CONFLICT
--    DO NOTHING.
CREATE TABLE IF NOT EXISTS adaptive_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  source TEXT NOT NULL CHECK (source IN ('scheduled', 'admin')),
  source_policy_version TEXT NOT NULL CHECK (length(source_policy_version) BETWEEN 1 AND 64),
  source_policy_hash TEXT NOT NULL CHECK (length(source_policy_hash) = 64),
  state TEXT NOT NULL CHECK (state IN ('running', 'eligible', 'rejected', 'failed')),
  config_snapshot TEXT NOT NULL CHECK (json_valid(config_snapshot)),
  config_hash TEXT NOT NULL CHECK (length(config_hash) = 64),
  train_window_start INTEGER NOT NULL,
  train_window_end INTEGER NOT NULL,
  holdout_window_start INTEGER NOT NULL,
  holdout_window_end INTEGER NOT NULL,
  train_count INTEGER NOT NULL DEFAULT 0 CHECK (train_count >= 0),
  holdout_count INTEGER NOT NULL DEFAULT 0 CHECK (holdout_count >= 0),
  static_holdout_n INTEGER NOT NULL DEFAULT 0 CHECK (static_holdout_n >= 0),
  learned_holdout_n INTEGER NOT NULL DEFAULT 0 CHECK (learned_holdout_n >= 0),
  static_quality_lcb REAL CHECK (static_quality_lcb IS NULL OR (static_quality_lcb >= 0 AND static_quality_lcb <= 1)),
  learned_quality_lcb REAL CHECK (learned_quality_lcb IS NULL OR (learned_quality_lcb >= 0 AND learned_quality_lcb <= 1)),
  static_reward_mean REAL CHECK (static_reward_mean IS NULL OR (static_reward_mean >= -1 AND static_reward_mean <= 1)),
  learned_reward_mean REAL CHECK (learned_reward_mean IS NULL OR (learned_reward_mean >= -1 AND learned_reward_mean <= 1)),
  static_error_rate REAL CHECK (static_error_rate IS NULL OR (static_error_rate >= 0 AND static_error_rate <= 1)),
  learned_error_rate REAL CHECK (learned_error_rate IS NULL OR (learned_error_rate >= 0 AND learned_error_rate <= 1)),
  static_p95_latency_ms INTEGER CHECK (static_p95_latency_ms IS NULL OR static_p95_latency_ms >= 0),
  learned_p95_latency_ms INTEGER CHECK (learned_p95_latency_ms IS NULL OR learned_p95_latency_ms >= 0),
  static_cost_per_success_microusd INTEGER CHECK (static_cost_per_success_microusd IS NULL OR static_cost_per_success_microusd >= 0),
  learned_cost_per_success_microusd INTEGER CHECK (learned_cost_per_success_microusd IS NULL OR learned_cost_per_success_microusd >= 0),
  cost_reduction_bps INTEGER CHECK (cost_reduction_bps IS NULL OR cost_reduction_bps >= 0),
  cost_components TEXT NOT NULL CHECK (json_valid(cost_components)),
  segment_count INTEGER NOT NULL DEFAULT 0 CHECK (segment_count >= 0),
  decision TEXT NOT NULL CHECK (decision IN ('eligible', 'rejected')),
  rejection_code TEXT
    CHECK (rejection_code IS NULL OR rejection_code IN (
      'insufficient_evidence', 'insufficient_holdout', 'quality_noninferiority',
      'error_regression', 'latency_regression', 'cost_gate', 'no_promoted_candidates',
      'invalid_evidence', 'disabled', 'already_claimed'
    )),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 64),
  draft_hash TEXT CHECK (draft_hash IS NULL OR length(draft_hash) = 64),
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK (decision = 'rejected' OR rejection_code IS NULL),
  CHECK (
    (state = 'running' AND finished_at IS NULL) OR
    (state IN ('eligible', 'rejected', 'failed') AND finished_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_adaptive_runs_project_created
  ON adaptive_runs(project_id, created_at DESC, id);

-- 4. Materialized per-run segment routes. Aliases are validated against
--    accepted promotions at materialization time and again at serve time.
CREATE TABLE IF NOT EXISTS adaptive_segment_routes (
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  segment_key TEXT NOT NULL CHECK (length(segment_key) BETWEEN 12 AND 160),
  selected_alias TEXT NOT NULL CHECK (length(selected_alias) BETWEEN 1 AND 128),
  safe_alias TEXT NOT NULL CHECK (safe_alias = 'static:baseline'),
  exploration_alias TEXT CHECK (exploration_alias IS NULL OR length(exploration_alias) BETWEEN 1 AND 128),
  samples_train INTEGER NOT NULL CHECK (samples_train >= 0),
  reward_mean REAL CHECK (reward_mean IS NULL OR (reward_mean >= -1 AND reward_mean <= 1)),
  reward_lcb REAL CHECK (reward_lcb IS NULL OR (reward_lcb >= -1 AND reward_lcb <= 1)),
  uncertainty REAL NOT NULL CHECK (uncertainty >= 0 AND uncertainty <= 1),
  success_rate REAL CHECK (success_rate IS NULL OR (success_rate >= 0 AND success_rate <= 1)),
  error_rate REAL CHECK (error_rate IS NULL OR (error_rate >= 0 AND error_rate <= 1)),
  p95_latency_ms INTEGER CHECK (p95_latency_ms IS NULL OR p95_latency_ms >= 0),
  cost_per_success_microusd INTEGER CHECK (cost_per_success_microusd IS NULL OR cost_per_success_microusd >= 0),
  total_cost_microusd INTEGER NOT NULL CHECK (total_cost_microusd >= 0),
  confident INTEGER NOT NULL DEFAULT 0 CHECK (confident IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, segment_key)
);

-- 5. Adaptive deployments: one head row per project. Activation is
--    operator-only; reversion is manual or drift-triggered and returns
--    traffic to the ordinary last accepted Stage-2 policy.
CREATE TABLE IF NOT EXISTS adaptive_deployments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  state TEXT NOT NULL CHECK (state IN ('inactive', 'active', 'reverted')),
  source_policy_version TEXT NOT NULL CHECK (length(source_policy_version) BETWEEN 1 AND 64),
  source_policy_hash TEXT NOT NULL CHECK (length(source_policy_hash) = 64),
  previous_policy_version TEXT NOT NULL CHECK (length(previous_policy_version) BETWEEN 1 AND 64),
  previous_policy_hash TEXT NOT NULL CHECK (length(previous_policy_hash) = 64),
  activated_by_key_id TEXT REFERENCES api_keys(id),
  activated_pseudonym TEXT NOT NULL,
  activation_reason TEXT NOT NULL CHECK (length(activation_reason) BETWEEN 1 AND 280),
  activated_at INTEGER NOT NULL,
  reverted_by_key_id TEXT REFERENCES api_keys(id),
  reverted_pseudonym TEXT,
  revert_reason TEXT CHECK (revert_reason IS NULL OR length(revert_reason) BETWEEN 1 AND 280),
  reverted_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id),
  CHECK (
    (state = 'reverted' AND reverted_at IS NOT NULL AND reverted_pseudonym IS NOT NULL AND revert_reason IS NOT NULL) OR
    (state IN ('inactive', 'active') AND reverted_at IS NULL AND reverted_pseudonym IS NULL AND revert_reason IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_adaptive_deployments_active
  ON adaptive_deployments(project_id) WHERE state = 'active';

-- 6. Sampled adaptive observations (metadata only, idempotent per request)
--    and structured adaptive outcomes for holdout/explore/learned/safe
--    traffic. The ledger is stored as bounded JSON components + integer
--    micro-USD totals.
CREATE TABLE IF NOT EXISTS adaptive_observations (
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  deployment_id TEXT NOT NULL REFERENCES adaptive_deployments(id),
  segment_key TEXT NOT NULL CHECK (length(segment_key) BETWEEN 12 AND 160),
  cohort TEXT NOT NULL CHECK (cohort IN ('holdout', 'learned', 'explore', 'safe')),
  policy_version TEXT NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 64),
  model_alias TEXT NOT NULL CHECK (length(model_alias) BETWEEN 1 AND 128),
  task_class TEXT NOT NULL CHECK (length(task_class) BETWEEN 1 AND 32),
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  error_code TEXT,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  total_microusd INTEGER NOT NULL CHECK (total_microusd >= 0),
  cost_components TEXT NOT NULL CHECK (json_valid(cost_components)),
  adaptive_split_key TEXT NOT NULL CHECK (length(adaptive_split_key) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_adaptive_observations_evidence
  ON adaptive_observations(project_id, run_id, cohort, created_at, request_id);
CREATE INDEX IF NOT EXISTS idx_adaptive_observations_deployment
  ON adaptive_observations(deployment_id, cohort, created_at);
CREATE INDEX IF NOT EXISTS idx_adaptive_observations_retention
  ON adaptive_observations(project_id, created_at);

CREATE TABLE IF NOT EXISTS adaptive_outcomes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  cohort TEXT NOT NULL CHECK (cohort IN ('holdout', 'learned', 'explore', 'safe')),
  signal_type TEXT NOT NULL CHECK (signal_type IN ('thumbs', 'rating', 'task_outcome')),
  reward REAL NOT NULL CHECK (reward >= -1 AND reward <= 1),
  validator_version TEXT NOT NULL CHECK (length(validator_version) BETWEEN 1 AND 64),
  idempotency_key TEXT CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, request_id, signal_type)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_adaptive_outcomes_idem
  ON adaptive_outcomes(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_adaptive_outcomes_retention
  ON adaptive_outcomes(project_id, created_at);

-- 7. Append-only adaptive audit events (config/promotion/run/activation/
--    revert). before/after carry canonical hashes only — never content or
--    secrets.
CREATE TABLE IF NOT EXISTS adaptive_audit_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor_key_id TEXT,
  actor_pseudonym TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'adaptive_config_updated', 'model_promotion_accepted', 'model_promotion_retired',
    'adaptive_run_created', 'adaptive_run_materialized',
    'adaptive_activated', 'adaptive_reverted'
  )),
  target_type TEXT NOT NULL CHECK (target_type IN (
    'adaptive_config', 'model_promotion', 'adaptive_run', 'adaptive_deployment'
  )),
  target_id TEXT NOT NULL,
  before_hash TEXT,
  after_hash TEXT,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_adaptive_audit_project_created
  ON adaptive_audit_events(project_id, created_at DESC);

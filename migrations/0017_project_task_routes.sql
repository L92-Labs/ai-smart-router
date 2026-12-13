-- Operator task-route pins per project (ADR-0029).
--
-- `task_key` is either a task family (e.g. `code-generation`) or a fine
-- subtype (e.g. `ui-implementation`); subtype keys take precedence over
-- family keys at routing time. `alias` is a catalog alias; pins never
-- widen project permissions — routing re-runs every hard filter.
-- Updates append an immutable audit row in the same transaction.

CREATE TABLE IF NOT EXISTS project_task_routes (
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_key TEXT NOT NULL,
  alias TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (project_id, task_key)
);

CREATE TABLE IF NOT EXISTS project_task_route_audit (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor_pseudonym TEXT NOT NULL,
  task_key TEXT NOT NULL,
  old_alias TEXT,
  new_alias TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_route_audit_project
  ON project_task_route_audit(project_id, created_at DESC);

-- Widen classifier_source to admit 'decision-model' (ADR-0029). SQLite
-- cannot alter a CHECK constraint in place, so request_activity is
-- rebuilt with the widened domain and every existing row copied.
-- All other column definitions and checks are preserved verbatim from
-- migrations 0006/0007/0009/0010/0013/0016.

CREATE TABLE request_activity_rebuilt (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  key_id TEXT NOT NULL REFERENCES api_keys(id),
  model_alias TEXT NOT NULL,
  reason TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  stream INTEGER NOT NULL CHECK (stream IN (0, 1)),
  status INTEGER NOT NULL CHECK (status BETWEEN 100 AND 599),
  upstream_status INTEGER CHECK (upstream_status IS NULL OR upstream_status BETWEEN 100 AND 599),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  estimated_microusd INTEGER NOT NULL DEFAULT 0 CHECK (estimated_microusd >= 0),
  fallback_count INTEGER NOT NULL DEFAULT 0 CHECK (fallback_count >= 0),
  cache_status TEXT NOT NULL,
  error_code TEXT,
  stream_outcome TEXT,
  mode TEXT,
  task_class TEXT,
  risk_class TEXT,
  policy_source TEXT,
  affinity TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  escalations INTEGER NOT NULL DEFAULT 0 CHECK (escalations >= 0),
  experiment_id TEXT,
  cohort TEXT,
  adaptive_run_id TEXT,
  adaptive_cohort TEXT,
  created_at INTEGER NOT NULL,
  provider_name TEXT,
  upstream_model TEXT,
  gateway_log_id TEXT,
  generation_id TEXT,
  finish_reason TEXT,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
  cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
  time_to_first_token_ms INTEGER CHECK (time_to_first_token_ms IS NULL OR time_to_first_token_ms >= 0),
  actual_microusd INTEGER CHECK (actual_microusd IS NULL OR actual_microusd >= 0),
  cost_kind TEXT NOT NULL DEFAULT 'catalog_estimate'
    CHECK (cost_kind IN ('catalog_estimate', 'provider_reported')),
  attempt_timeline TEXT
    CHECK (attempt_timeline IS NULL OR json_valid(attempt_timeline)),
  router_decision_ms INTEGER
    CHECK (router_decision_ms IS NULL OR router_decision_ms >= 0),
  upstream_headers_ms INTEGER
    CHECK (upstream_headers_ms IS NULL OR upstream_headers_ms >= 0),
  upstream_ttft_ms INTEGER
    CHECK (upstream_ttft_ms IS NULL OR upstream_ttft_ms >= 0),
  provider_routing_mode TEXT,
  openrouter_latency_ms INTEGER
    CHECK (openrouter_latency_ms IS NULL OR openrouter_latency_ms >= 0),
  openrouter_generation_ms INTEGER
    CHECK (openrouter_generation_ms IS NULL OR openrouter_generation_ms >= 0),
  openrouter_moderation_ms INTEGER
    CHECK (openrouter_moderation_ms IS NULL OR openrouter_moderation_ms >= 0),
  openrouter_num_fetches INTEGER
    CHECK (openrouter_num_fetches IS NULL OR openrouter_num_fetches >= 0),
  openrouter_router TEXT,
  openrouter_upstream_id TEXT,
  openrouter_service_tier TEXT,
  complexity_score REAL
    CHECK (complexity_score IS NULL OR complexity_score BETWEEN 0 AND 1),
  task_subtype TEXT
    CHECK (task_subtype IS NULL OR length(task_subtype) BETWEEN 1 AND 64),
  classifier_source TEXT
    CHECK (classifier_source IS NULL OR
           classifier_source IN ('caller', 'local', 'decision-model')),
  classifier_confidence REAL
    CHECK (classifier_confidence IS NULL OR classifier_confidence BETWEEN 0 AND 1),
  pool TEXT NOT NULL DEFAULT 'all'
    CHECK (pool IN ('all', 'glm', 'openai', 'anthropic'))
);

INSERT INTO request_activity_rebuilt SELECT * FROM request_activity;
DROP TABLE request_activity;
ALTER TABLE request_activity_rebuilt RENAME TO request_activity;

CREATE INDEX IF NOT EXISTS idx_request_activity_project_created
  ON request_activity(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_activity_project_request
  ON request_activity(project_id, request_id);
CREATE INDEX IF NOT EXISTS idx_request_activity_project_model_created
  ON request_activity(project_id, model_alias, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_activity_project_generation
  ON request_activity(project_id, generation_id);
CREATE INDEX IF NOT EXISTS idx_request_activity_project_pool_created
  ON request_activity(project_id, pool, created_at DESC);

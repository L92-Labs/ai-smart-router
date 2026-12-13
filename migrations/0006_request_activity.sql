-- Queryable, privacy-safe request activity for the operator console.
-- Metadata only: prompts, completions, credentials, and provider bodies are
-- deliberately absent (ADR-0005). Cost is an estimate from the routing catalog.

CREATE TABLE IF NOT EXISTS request_activity (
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
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_request_activity_project_created
  ON request_activity(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_activity_project_request
  ON request_activity(project_id, request_id);
CREATE INDEX IF NOT EXISTS idx_request_activity_project_model_created
  ON request_activity(project_id, model_alias, created_at DESC);

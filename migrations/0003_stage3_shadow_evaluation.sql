-- Stage 3 shadow execution and offline evaluation (ADR-0009).
-- D1 is authoritative for opt-in, idempotent claims, and spend caps.
-- Raw prompts/completions are never stored in D1.

ALTER TABLE projects ADD COLUMN shadow_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (shadow_enabled IN (0, 1));
ALTER TABLE projects ADD COLUMN shadow_target_alias TEXT;
ALTER TABLE projects ADD COLUMN shadow_sample_bps INTEGER NOT NULL DEFAULT 0
  CHECK (shadow_sample_bps BETWEEN 0 AND 10000);
ALTER TABLE projects ADD COLUMN shadow_per_request_cap_microusd INTEGER NOT NULL DEFAULT 0
  CHECK (shadow_per_request_cap_microusd >= 0);
ALTER TABLE projects ADD COLUMN shadow_daily_cap_microusd INTEGER NOT NULL DEFAULT 0
  CHECK (shadow_daily_cap_microusd >= 0);
ALTER TABLE projects ADD COLUMN shadow_capture_content INTEGER NOT NULL DEFAULT 0
  CHECK (shadow_capture_content IN (0, 1));
ALTER TABLE projects ADD COLUMN shadow_retention_days INTEGER NOT NULL DEFAULT 30
  CHECK (shadow_retention_days BETWEEN 1 AND 365);

CREATE TABLE IF NOT EXISTS shadow_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  catalog_version TEXT NOT NULL,
  primary_alias TEXT NOT NULL,
  shadow_alias TEXT NOT NULL,
  task_class TEXT NOT NULL,
  risk_class TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'started', 'completed', 'failed', 'skipped_cap', 'skipped_config',
    'skipped_policy', 'abandoned'
  )),
  estimated_microusd INTEGER NOT NULL CHECK (estimated_microusd >= 0),
  primary_estimated_microusd INTEGER NOT NULL CHECK (primary_estimated_microusd >= 0),
  actual_microusd INTEGER CHECK (actual_microusd IS NULL OR actual_microusd >= 0),
  primary_cache_status TEXT NOT NULL,
  shadow_cache_status TEXT NOT NULL DEFAULT 'skip',
  provider_status INTEGER,
  error_code TEXT,
  content_r2_key TEXT,
  content_encryption_version INTEGER,
  capture_expires_at INTEGER,
  delivery_attempt INTEGER NOT NULL CHECK (delivery_attempt >= 1),
  spend_day TEXT NOT NULL CHECK (length(spend_day) = 10),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, request_id, shadow_alias)
);

CREATE INDEX IF NOT EXISTS idx_shadow_jobs_project_state
  ON shadow_jobs(project_id, state, started_at);
CREATE INDEX IF NOT EXISTS idx_shadow_jobs_capture_expiry
  ON shadow_jobs(capture_expires_at)
  WHERE content_r2_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS shadow_usage (
  project_id TEXT NOT NULL REFERENCES projects(id),
  day TEXT NOT NULL CHECK (length(day) = 10),
  reserved_microusd INTEGER NOT NULL DEFAULT 0 CHECK (reserved_microusd >= 0),
  actual_microusd INTEGER NOT NULL DEFAULT 0 CHECK (actual_microusd >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, day)
);

CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  shadow_job_id TEXT NOT NULL UNIQUE REFERENCES shadow_jobs(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  task_class TEXT NOT NULL,
  primary_alias TEXT NOT NULL,
  shadow_alias TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  catalog_version TEXT NOT NULL,
  validator_version TEXT NOT NULL,
  primary_valid INTEGER CHECK (primary_valid IS NULL OR primary_valid IN (0, 1)),
  shadow_valid INTEGER CHECK (shadow_valid IS NULL OR shadow_valid IN (0, 1)),
  shadow_latency_ms INTEGER CHECK (shadow_latency_ms IS NULL OR shadow_latency_ms >= 0),
  provider_status INTEGER,
  failure_code TEXT,
  estimated_microusd INTEGER NOT NULL CHECK (estimated_microusd >= 0),
  primary_estimated_microusd INTEGER NOT NULL CHECK (primary_estimated_microusd >= 0),
  actual_microusd INTEGER CHECK (actual_microusd IS NULL OR actual_microusd >= 0),
  primary_cache_status TEXT NOT NULL,
  shadow_cache_status TEXT NOT NULL,
  content_captured INTEGER NOT NULL DEFAULT 0 CHECK (content_captured IN (0, 1)),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evaluations_project_shadow_created
  ON evaluations(project_id, shadow_alias, created_at);

-- Named routing profiles ("scenarios", ADR-0031).
--
-- A profile combines a model pool with an ordered DIRECT provider-pool
-- preference for one project: callers select it by id via
-- `router.profile`, or it is the project default. OpenRouter is ALWAYS
-- the implicit fail-safe tail regardless of profile content.
-- `default_profile_id` names the project's default scenario; at most one
-- profile per project carries the default flag (enforced at write time).

ALTER TABLE projects ADD COLUMN default_profile_id TEXT;

CREATE TABLE IF NOT EXISTS project_routing_profiles (
  project_id TEXT NOT NULL REFERENCES projects(id),
  profile_id TEXT NOT NULL,
  model_pool TEXT NOT NULL DEFAULT 'all'
    CHECK (model_pool IN ('all', 'glm', 'openai', 'anthropic')),
  provider_pool TEXT NOT NULL CHECK (json_valid(provider_pool)),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (project_id, profile_id)
);

CREATE TABLE IF NOT EXISTS project_routing_profile_audit (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor_pseudonym TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_routing_profile_audit_project
  ON project_routing_profile_audit(project_id, created_at DESC);

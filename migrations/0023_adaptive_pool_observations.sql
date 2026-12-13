-- A separate ledger preserves the historical all-pool observation foreign key.
-- Named observations may only reference an active head from the same project,
-- pool, and run. Migration 0021 has no active state, so this is fail-closed
-- until a separately reviewed activation migration and runtime path ship.
CREATE TABLE IF NOT EXISTS adaptive_pool_observations (
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  deployment_id TEXT NOT NULL REFERENCES adaptive_pool_deployments(id),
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

CREATE INDEX IF NOT EXISTS idx_adaptive_pool_observations_evidence
  ON adaptive_pool_observations(project_id, pool, run_id, cohort, created_at, request_id);
CREATE INDEX IF NOT EXISTS idx_adaptive_pool_observations_deployment
  ON adaptive_pool_observations(deployment_id, cohort, created_at);
CREATE INDEX IF NOT EXISTS idx_adaptive_pool_observations_retention
  ON adaptive_pool_observations(project_id, created_at);

CREATE TRIGGER IF NOT EXISTS adaptive_pool_observations_require_active
BEFORE INSERT ON adaptive_pool_observations
WHEN NOT EXISTS (
  SELECT 1 FROM adaptive_pool_deployments d
  JOIN adaptive_runs r ON r.id = d.run_id
  WHERE d.id = NEW.deployment_id AND d.project_id = NEW.project_id
    AND d.pool = NEW.pool AND d.run_id = NEW.run_id
    AND r.project_id = NEW.project_id AND r.pool = NEW.pool
    AND d.state = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'named observation requires active matching deployment and run');
END;

CREATE TRIGGER IF NOT EXISTS adaptive_pool_observations_immutable
BEFORE UPDATE ON adaptive_pool_observations
BEGIN
  SELECT RAISE(ABORT, 'named observations are immutable');
END;

-- Named-pool Stage-5 deployment heads are preparatory only. A staged head
-- cannot serve traffic; the historical all-pool head and its foreign keys
-- remain untouched.
CREATE TABLE IF NOT EXISTS adaptive_pool_deployments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  state TEXT NOT NULL CHECK (state IN ('staged', 'reverted')),
  source_policy_version TEXT NOT NULL CHECK (length(source_policy_version) BETWEEN 1 AND 64),
  source_policy_hash TEXT NOT NULL CHECK (length(source_policy_hash) = 64),
  previous_policy_version TEXT NOT NULL CHECK (length(previous_policy_version) BETWEEN 1 AND 64),
  previous_policy_hash TEXT NOT NULL CHECK (length(previous_policy_hash) = 64),
  staged_by_key_id TEXT REFERENCES api_keys(id),
  staged_pseudonym TEXT NOT NULL,
  stage_reason TEXT NOT NULL CHECK (length(stage_reason) BETWEEN 1 AND 280),
  staged_at INTEGER NOT NULL,
  reverted_by_key_id TEXT REFERENCES api_keys(id),
  reverted_pseudonym TEXT,
  revert_reason TEXT CHECK (revert_reason IS NULL OR length(revert_reason) BETWEEN 1 AND 280),
  reverted_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, pool),
  CHECK (
    (state = 'reverted' AND reverted_at IS NOT NULL AND reverted_pseudonym IS NOT NULL AND revert_reason IS NOT NULL) OR
    (state = 'staged' AND reverted_at IS NULL AND reverted_pseudonym IS NULL AND revert_reason IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_adaptive_pool_deployments_staged
  ON adaptive_pool_deployments(project_id, pool) WHERE state = 'staged';

CREATE TABLE IF NOT EXISTS adaptive_pool_deployment_audit (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  actor_key_id TEXT REFERENCES api_keys(id),
  actor_pseudonym TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('staged', 'reverted')),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_adaptive_pool_deployment_audit_project_pool_time
  ON adaptive_pool_deployment_audit(project_id, pool, created_at DESC, id);

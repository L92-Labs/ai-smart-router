-- Named-pool learned serving is opt-in per project and pool. Zero means off;
-- the hard 5% cap prevents an operator typo from making a new route default.
CREATE TABLE IF NOT EXISTS adaptive_pool_rollouts (
  project_id TEXT NOT NULL REFERENCES projects(id),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  canary_bps INTEGER NOT NULL DEFAULT 0 CHECK (canary_bps BETWEEN 0 AND 500),
  updated_by_key_id TEXT REFERENCES api_keys(id),
  updated_pseudonym TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, pool)
);

CREATE TABLE IF NOT EXISTS adaptive_pool_rollout_audit (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  actor_key_id TEXT REFERENCES api_keys(id),
  actor_pseudonym TEXT NOT NULL,
  before_bps INTEGER NOT NULL CHECK (before_bps BETWEEN 0 AND 500),
  after_bps INTEGER NOT NULL CHECK (after_bps BETWEEN 0 AND 500),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_adaptive_pool_rollout_audit_history
  ON adaptive_pool_rollout_audit(project_id, pool, created_at DESC, id);

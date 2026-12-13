-- Each named activation gets an immutable identity. The staged head remains
-- mutable; historical observations bind to this activation, not just its head.
CREATE TABLE IF NOT EXISTS adaptive_pool_serving_deployments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  deployment_id TEXT NOT NULL REFERENCES adaptive_pool_deployments(id),
  staged_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'reverted')),
  activated_by_key_id TEXT REFERENCES api_keys(id),
  activated_pseudonym TEXT NOT NULL,
  activation_reason TEXT NOT NULL CHECK (length(activation_reason) BETWEEN 1 AND 280),
  activated_at INTEGER NOT NULL,
  reverted_by_key_id TEXT REFERENCES api_keys(id),
  reverted_pseudonym TEXT,
  revert_reason TEXT CHECK (revert_reason IS NULL OR length(revert_reason) BETWEEN 1 AND 280),
  reverted_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (deployment_id, staged_at),
  CHECK (
    (state = 'reverted' AND reverted_at IS NOT NULL AND reverted_pseudonym IS NOT NULL AND revert_reason IS NOT NULL) OR
    (state = 'active' AND reverted_at IS NULL AND reverted_pseudonym IS NULL AND revert_reason IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_adaptive_pool_serving_one_active
  ON adaptive_pool_serving_deployments(project_id, pool) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS idx_adaptive_pool_serving_history
  ON adaptive_pool_serving_deployments(project_id, pool, activated_at DESC, id);

CREATE TABLE IF NOT EXISTS adaptive_pool_serving_audit (
  id TEXT PRIMARY KEY,
  serving_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  run_id TEXT NOT NULL REFERENCES adaptive_runs(id),
  actor_key_id TEXT REFERENCES api_keys(id),
  actor_pseudonym TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('activated', 'reverted')),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_adaptive_pool_serving_audit_history
  ON adaptive_pool_serving_audit(project_id, pool, created_at DESC, id);

-- Existing ledger is empty by construction: migration 0023 rejected every
-- insert while heads only had staged/reverted states. Keep it additive.
ALTER TABLE adaptive_pool_observations ADD COLUMN serving_deployment_id TEXT
  REFERENCES adaptive_pool_serving_deployments(id);
CREATE INDEX IF NOT EXISTS idx_adaptive_pool_observations_serving
  ON adaptive_pool_observations(serving_deployment_id, created_at);

DROP TRIGGER adaptive_pool_observations_require_active;
CREATE TRIGGER adaptive_pool_observations_require_active
BEFORE INSERT ON adaptive_pool_observations
WHEN NOT EXISTS (
  SELECT 1 FROM adaptive_pool_serving_deployments s
  JOIN adaptive_pool_deployments d ON d.id = s.deployment_id
  JOIN adaptive_runs r ON r.id = s.run_id
  WHERE s.id = NEW.serving_deployment_id AND s.project_id = NEW.project_id
    AND s.pool = NEW.pool AND s.run_id = NEW.run_id
    AND s.deployment_id = NEW.deployment_id AND s.state = 'active'
    AND d.project_id = s.project_id AND d.pool = s.pool
    AND d.run_id = s.run_id AND d.staged_at = s.staged_at AND d.state = 'staged'
    AND r.project_id = s.project_id AND r.pool = s.pool
)
BEGIN
  SELECT RAISE(ABORT, 'named observation requires active matching serving deployment');
END;

CREATE TRIGGER IF NOT EXISTS adaptive_pool_serving_require_matching_head
BEFORE INSERT ON adaptive_pool_serving_deployments
WHEN NOT EXISTS (
  SELECT 1 FROM adaptive_pool_deployments h
  JOIN adaptive_runs r ON r.id = h.run_id
  WHERE h.id = NEW.deployment_id AND h.project_id = NEW.project_id
    AND h.pool = NEW.pool AND h.run_id = NEW.run_id
    AND h.staged_at = NEW.staged_at AND h.state = 'staged'
    AND r.project_id = NEW.project_id AND r.pool = NEW.pool
    AND r.state = 'eligible' AND r.decision = 'eligible'
)
BEGIN
  SELECT RAISE(ABORT, 'named activation requires staged matching head and eligible run');
END;

CREATE TRIGGER IF NOT EXISTS adaptive_pool_serving_identity_immutable
BEFORE UPDATE OF id, project_id, pool, run_id, deployment_id, staged_at
ON adaptive_pool_serving_deployments
BEGIN
  SELECT RAISE(ABORT, 'named activation identity is immutable');
END;

CREATE TRIGGER IF NOT EXISTS adaptive_pool_serving_no_reactivation
BEFORE UPDATE OF state ON adaptive_pool_serving_deployments
WHEN OLD.state = 'reverted' AND NEW.state <> OLD.state
BEGIN
  SELECT RAISE(ABORT, 'reverted named activation cannot reactivate');
END;

CREATE TRIGGER IF NOT EXISTS adaptive_pool_head_active_guard
BEFORE UPDATE ON adaptive_pool_deployments
WHEN EXISTS (
  SELECT 1 FROM adaptive_pool_serving_deployments s
  WHERE s.deployment_id = OLD.id AND s.state = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'revert named activation before changing staged head');
END;

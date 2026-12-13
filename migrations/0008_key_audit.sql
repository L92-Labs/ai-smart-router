-- API-key lifecycle audit is separate from Stage-4 policy/experiment audit
-- because the original table has intentionally narrow CHECK constraints.
CREATE TABLE IF NOT EXISTS key_audit_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor_key_id TEXT NOT NULL REFERENCES api_keys(id),
  actor_pseudonym TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('api_key_created', 'api_key_revoked')),
  target_key_id TEXT NOT NULL REFERENCES api_keys(id),
  target_prefix TEXT NOT NULL,
  target_role TEXT NOT NULL CHECK (target_role IN ('inference', 'feedback', 'admin')),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_key_audit_project_created
  ON key_audit_events(project_id, created_at DESC);

-- Project-scoped default for callers that omit router.pool. Existing projects
-- remain unrestricted. Explicit request pools still take precedence.
ALTER TABLE projects ADD COLUMN default_pool TEXT NOT NULL DEFAULT 'all'
  CHECK (default_pool IN ('all', 'glm', 'openai', 'anthropic'));

CREATE TABLE IF NOT EXISTS project_pool_audit (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor_pseudonym TEXT NOT NULL,
  old_pool TEXT NOT NULL,
  new_pool TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_pool_audit_project
  ON project_pool_audit(project_id, created_at DESC);

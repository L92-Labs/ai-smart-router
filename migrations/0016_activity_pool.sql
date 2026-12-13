-- Record the effective project/request pool for every observed generation.
ALTER TABLE request_activity ADD COLUMN pool TEXT NOT NULL DEFAULT 'all'
  CHECK (pool IN ('all', 'glm', 'openai', 'anthropic'));
CREATE INDEX IF NOT EXISTS idx_request_activity_project_pool_created
  ON request_activity(project_id, pool, created_at DESC);

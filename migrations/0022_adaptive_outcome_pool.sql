-- Bind Stage-5 feedback to the same effective pool as its observation and
-- run. Historical outcomes remain in the all pool.
ALTER TABLE adaptive_outcomes ADD COLUMN pool TEXT NOT NULL DEFAULT 'all'
  CHECK (pool IN ('all', 'glm', 'openai', 'anthropic'));

CREATE INDEX IF NOT EXISTS idx_adaptive_outcomes_pool_retention
  ON adaptive_outcomes(project_id, pool, created_at);

-- Tag immutable Stage-5 training runs with their evidence pool. Historical
-- runs are all-pool runs. Named-pool activation remains disabled until
-- promotions, deployment heads, feedback, drift, and admin controls have
-- independent pool authority (ADR-0030).
ALTER TABLE adaptive_runs ADD COLUMN pool TEXT NOT NULL DEFAULT 'all'
  CHECK (pool IN ('all', 'glm', 'openai', 'anthropic'));

CREATE INDEX IF NOT EXISTS idx_adaptive_runs_project_pool_created
  ON adaptive_runs(project_id, pool, created_at DESC, id);

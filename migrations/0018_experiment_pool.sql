-- Pool-scoped experiment evidence. Existing experiments and observations
-- belong to the all-pool cohort; named pools must opt in explicitly.
ALTER TABLE experiments ADD COLUMN pool TEXT NOT NULL DEFAULT 'all'
  CHECK (pool IN ('all', 'glm', 'openai', 'anthropic'));

ALTER TABLE experiment_observations ADD COLUMN pool TEXT NOT NULL DEFAULT 'all'
  CHECK (pool IN ('all', 'glm', 'openai', 'anthropic'));

CREATE INDEX IF NOT EXISTS idx_experiments_project_pool_state
  ON experiments(project_id, pool, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_experiment_observations_pool_evidence
  ON experiment_observations(project_id, pool, experiment_id, created_at, request_id);

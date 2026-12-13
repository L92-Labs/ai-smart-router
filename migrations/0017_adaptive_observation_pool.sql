-- Evidence partition foundation for ADR-0028. Existing Stage-5 runs are
-- all-pool only. Record the effective pool and make the current learner's
-- all-only predicate explicit before any named-pool deployment is introduced.
ALTER TABLE adaptive_observations ADD COLUMN pool TEXT NOT NULL DEFAULT 'all'
  CHECK (pool IN ('all', 'glm', 'openai', 'anthropic'));

CREATE INDEX IF NOT EXISTS idx_adaptive_observations_pool_evidence
  ON adaptive_observations(project_id, pool, created_at, request_id);

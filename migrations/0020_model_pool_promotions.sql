-- Named-pool promotion authority is separate from the historical all-pool
-- ledger. Existing project-wide rows and their uniqueness remain untouched.
CREATE TABLE IF NOT EXISTS model_pool_promotions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  pool TEXT NOT NULL CHECK (pool IN ('glm', 'openai', 'anthropic')),
  alias TEXT NOT NULL CHECK (length(alias) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK (state IN ('accepted', 'retired')),
  evidence_source TEXT NOT NULL DEFAULT 'stage4_experiment'
    CHECK (evidence_source = 'stage4_experiment'),
  evidence_id TEXT NOT NULL CHECK (length(evidence_id) BETWEEN 1 AND 128),
  evidence_hash TEXT NOT NULL CHECK (length(evidence_hash) = 64),
  evidence_sample_count INTEGER NOT NULL CHECK (evidence_sample_count > 0),
  accepted_by_key_id TEXT REFERENCES api_keys(id),
  accepted_pseudonym TEXT NOT NULL,
  accept_reason TEXT NOT NULL CHECK (length(accept_reason) BETWEEN 1 AND 280),
  retired_by_key_id TEXT REFERENCES api_keys(id),
  retired_pseudonym TEXT,
  retire_reason TEXT CHECK (retire_reason IS NULL OR length(retire_reason) BETWEEN 1 AND 280),
  accepted_at INTEGER NOT NULL,
  retired_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, pool, alias),
  CHECK (
    (state = 'accepted' AND retired_at IS NULL AND retired_pseudonym IS NULL AND retire_reason IS NULL) OR
    (state = 'retired' AND retired_at IS NOT NULL AND retired_pseudonym IS NOT NULL AND retire_reason IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_model_pool_promotions_project_pool_state
  ON model_pool_promotions(project_id, pool, state, alias);

-- Explicit OpenRouter provider routing and fair latency boundaries (ADR-0016).
-- Provider policy is project-scoped and audited. Activity remains metadata-only.

CREATE TABLE IF NOT EXISTS provider_routing_config (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  mode TEXT NOT NULL DEFAULT 'balanced'
    CHECK (mode IN ('balanced', 'lowest_cost', 'fastest_ttft', 'highest_throughput', 'pinned')),
  pinned_provider TEXT,
  allow_fallbacks INTEGER NOT NULL DEFAULT 1 CHECK (allow_fallbacks IN (0, 1)),
  zdr INTEGER NOT NULL DEFAULT 0 CHECK (zdr IN (0, 1)),
  data_collection TEXT NOT NULL DEFAULT 'allow' CHECK (data_collection IN ('allow', 'deny')),
  updated_by_key_id TEXT REFERENCES api_keys(id),
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK (
    (mode = 'pinned' AND pinned_provider IS NOT NULL AND allow_fallbacks = 0) OR
    (mode <> 'pinned' AND pinned_provider IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS provider_routing_audit (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor_key_id TEXT NOT NULL REFERENCES api_keys(id),
  actor_pseudonym TEXT NOT NULL,
  before_hash TEXT NOT NULL,
  after_hash TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provider_routing_audit_project_created
  ON provider_routing_audit(project_id, created_at DESC);

ALTER TABLE request_activity ADD COLUMN router_decision_ms INTEGER
  CHECK (router_decision_ms IS NULL OR router_decision_ms >= 0);
ALTER TABLE request_activity ADD COLUMN upstream_headers_ms INTEGER
  CHECK (upstream_headers_ms IS NULL OR upstream_headers_ms >= 0);
ALTER TABLE request_activity ADD COLUMN upstream_ttft_ms INTEGER
  CHECK (upstream_ttft_ms IS NULL OR upstream_ttft_ms >= 0);
ALTER TABLE request_activity ADD COLUMN provider_routing_mode TEXT;
ALTER TABLE request_activity ADD COLUMN openrouter_latency_ms INTEGER
  CHECK (openrouter_latency_ms IS NULL OR openrouter_latency_ms >= 0);
ALTER TABLE request_activity ADD COLUMN openrouter_generation_ms INTEGER
  CHECK (openrouter_generation_ms IS NULL OR openrouter_generation_ms >= 0);
ALTER TABLE request_activity ADD COLUMN openrouter_moderation_ms INTEGER
  CHECK (openrouter_moderation_ms IS NULL OR openrouter_moderation_ms >= 0);
ALTER TABLE request_activity ADD COLUMN openrouter_num_fetches INTEGER
  CHECK (openrouter_num_fetches IS NULL OR openrouter_num_fetches >= 0);
ALTER TABLE request_activity ADD COLUMN openrouter_router TEXT;
ALTER TABLE request_activity ADD COLUMN openrouter_upstream_id TEXT;
ALTER TABLE request_activity ADD COLUMN openrouter_service_tier TEXT;

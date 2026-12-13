-- Provider- and gateway-reported metadata for request diagnostics.
-- Content remains excluded: no prompts, completions, tool payloads, or secrets.

ALTER TABLE request_activity ADD COLUMN provider_name TEXT;
ALTER TABLE request_activity ADD COLUMN upstream_model TEXT;
ALTER TABLE request_activity ADD COLUMN gateway_log_id TEXT;
ALTER TABLE request_activity ADD COLUMN generation_id TEXT;
ALTER TABLE request_activity ADD COLUMN finish_reason TEXT;
ALTER TABLE request_activity ADD COLUMN input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0);
ALTER TABLE request_activity ADD COLUMN output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0);
ALTER TABLE request_activity ADD COLUMN reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0);
ALTER TABLE request_activity ADD COLUMN cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0);
ALTER TABLE request_activity ADD COLUMN time_to_first_token_ms INTEGER CHECK (time_to_first_token_ms IS NULL OR time_to_first_token_ms >= 0);
ALTER TABLE request_activity ADD COLUMN actual_microusd INTEGER CHECK (actual_microusd IS NULL OR actual_microusd >= 0);
ALTER TABLE request_activity ADD COLUMN cost_kind TEXT NOT NULL DEFAULT 'catalog_estimate'
  CHECK (cost_kind IN ('catalog_estimate', 'provider_reported'));
ALTER TABLE request_activity ADD COLUMN attempt_timeline TEXT
  CHECK (attempt_timeline IS NULL OR json_valid(attempt_timeline));

CREATE INDEX IF NOT EXISTS idx_request_activity_project_generation
  ON request_activity(project_id, generation_id);

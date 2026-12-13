-- Stage 1 control-plane tables (see docs/TRD.md §9, ADR-0007).
-- Only tables exercised by Stage 1 are created; later stages append
-- their own migrations.
--
-- CHECK constraints encode the value domains the application already
-- relies on (auth/service.ts status/role checks, daily usage counter).
-- The migration has not been applied anywhere yet, so the constraints
-- ship in the fresh DDL; revising them later means a new migration.

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  default_mode TEXT NOT NULL DEFAULT 'static:baseline',
  allowed_models TEXT NOT NULL CHECK (json_valid(allowed_models)),  -- JSON array of catalog aliases
  daily_request_limit INTEGER NOT NULL DEFAULT 0 CHECK (daily_request_limit >= 0), -- 0 = unlimited
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL UNIQUE,                  -- non-secret lookup prefix
  key_salt TEXT NOT NULL,                       -- per-key salt (hex)
  key_hash TEXT NOT NULL,                       -- sha256(salt + "." + secret) (hex)
  project_id TEXT NOT NULL REFERENCES projects(id),
  role TEXT NOT NULL DEFAULT 'inference' CHECK (role IN ('inference', 'feedback', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_api_keys_project ON api_keys(project_id);

CREATE TABLE IF NOT EXISTS project_usage (
  project_id TEXT NOT NULL REFERENCES projects(id),
  day TEXT NOT NULL CHECK (length(day) = 10),   -- YYYY-MM-DD (UTC)
  requests INTEGER NOT NULL DEFAULT 0 CHECK (requests >= 0),
  PRIMARY KEY (project_id, day)
);

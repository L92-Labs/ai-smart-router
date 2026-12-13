-- Stage 2 policy tables (ADR-0008 D2, TRD §9).
--
-- D1 is the CANONICAL store for accepted policies. A policy is one
-- immutable JSON document; `doc_hash` is the sha256 of the canonical
-- JSON serialization and is re-verified on every read — a row whose hash
-- does not match its document is discarded in favor of the compiled
-- default, never repaired in place. Publication (draft -> accepted ->
-- retired transitions) is Stage 4's admin surface; Stage 2 only reads
-- `accepted` rows.
--
-- `policy_routes` from TRD §9 is deliberately deferred to Stage 4: routes
-- live inside the accepted document, and Stage 2 has no writer for a
-- standalone routes table (avoiding dead schema, ADR-0008).

CREATE TABLE IF NOT EXISTS policies (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  version TEXT NOT NULL,                       -- policy version, e.g. 'v2'
  status TEXT NOT NULL CHECK (status IN ('draft', 'accepted', 'retired')),
  document TEXT NOT NULL CHECK (json_valid(document)),  -- canonical JSON policy document
  doc_hash TEXT NOT NULL,                      -- sha256 hex of the canonical document JSON
  created_at INTEGER NOT NULL,
  accepted_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_policies_project_version ON policies(project_id, version);
CREATE INDEX IF NOT EXISTS idx_policies_project_status ON policies(project_id, status, accepted_at DESC);

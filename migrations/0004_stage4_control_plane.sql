-- Stage 4 online experiments and operator control plane (ADR-0010).
--
-- D1 is the canonical authority for experiment state, cohort
-- observations, structured feedback outcomes, and the append-only audit
-- log. Raw prompts/completions, session ids, feedback text, API keys,
-- and user identifiers are never stored here (ADR-0005).

-- Creator/reason linkage for the Stage-4 admin surface (draft creation).
ALTER TABLE policies ADD COLUMN created_by_key_id TEXT REFERENCES api_keys(id);
ALTER TABLE policies ADD COLUMN create_reason TEXT
  CHECK (create_reason IS NULL OR (length(create_reason) BETWEEN 1 AND 280));

CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY,                            -- opaque random id
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'running', 'stopped', 'completed')),
  scope TEXT NOT NULL CHECK (scope IN ('request', 'session')),
  -- The control arm is the literal static baseline selector. It cannot
  -- be changed or removed: the CHECK pins the value and no UPDATE path
  -- touches this column.
  control_selector TEXT NOT NULL DEFAULT 'static:baseline'
    CHECK (control_selector = 'static:baseline'),
  -- Treatment must reference an existing canonical policy row for the
  -- same project (composite FK over the unique (project_id, version)
  -- index) plus its canonical document hash for verification.
  treatment_policy_version TEXT NOT NULL,
  treatment_policy_hash TEXT NOT NULL CHECK (length(treatment_policy_hash) = 64),
  -- Treatment allocation in basis points. 1..9999 keeps the immutable
  -- static control arm at >= 1 bps while the experiment runs.
  allocation_bps INTEGER NOT NULL CHECK (allocation_bps BETWEEN 1 AND 9999),
  guardrails TEXT NOT NULL CHECK (json_valid(guardrails)),  -- strict validated JSON
  created_by_key_id TEXT REFERENCES api_keys(id),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  stopped_at INTEGER,
  stopped_reason TEXT CHECK (stopped_reason IS NULL OR length(stopped_reason) BETWEEN 1 AND 280),
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id, treatment_policy_version)
    REFERENCES policies(project_id, version),
  CHECK (
    (state = 'draft' AND started_at IS NULL AND stopped_at IS NULL) OR
    (state = 'running' AND started_at IS NOT NULL AND stopped_at IS NULL) OR
    (state IN ('stopped', 'completed') AND started_at IS NOT NULL AND stopped_at IS NOT NULL)
  )
);

-- At most one running experiment per project.
CREATE UNIQUE INDEX IF NOT EXISTS idx_experiments_project_running
  ON experiments(project_id) WHERE state = 'running';
CREATE INDEX IF NOT EXISTS idx_experiments_project_created
  ON experiments(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiments_running_created
  ON experiments(created_at, id) WHERE state = 'running';

-- Bounded per-request cohort observations: metadata only, idempotent on
-- duplicate request ids within one experiment.
CREATE TABLE IF NOT EXISTS experiment_observations (
  experiment_id TEXT NOT NULL REFERENCES experiments(id),
  request_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  cohort TEXT NOT NULL CHECK (cohort IN ('control', 'treatment')),
  policy_version TEXT NOT NULL,
  model_alias TEXT NOT NULL,
  task_class TEXT NOT NULL,
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  error_code TEXT,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  estimated_microusd INTEGER NOT NULL CHECK (estimated_microusd >= 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (experiment_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_observations_project_request
  ON experiment_observations(project_id, request_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_observations_experiment_cohort
  ON experiment_observations(experiment_id, cohort, duration_ms);

-- Structured numeric feedback outcomes, joined to the observation's
-- experiment/cohort at insert. No free text is accepted or stored.
CREATE TABLE IF NOT EXISTS outcomes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  experiment_id TEXT NOT NULL REFERENCES experiments(id),
  cohort TEXT NOT NULL CHECK (cohort IN ('control', 'treatment')),
  signal_type TEXT NOT NULL CHECK (signal_type IN (
    'thumbs', 'rating', 'task_outcome'
  )),
  reward REAL NOT NULL CHECK (reward >= -1 AND reward <= 1),
  validator_version TEXT NOT NULL CHECK (length(validator_version) BETWEEN 1 AND 64),
  idempotency_key TEXT CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, request_id, signal_type)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_outcomes_project_idem
  ON outcomes(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_outcomes_experiment_cohort
  ON outcomes(experiment_id, cohort);

-- Append-only operator/system audit trail. before/after carry canonical
-- document hashes only — never content or secrets.
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor_key_id TEXT,
  actor_pseudonym TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'policy_draft_created', 'policy_published', 'policy_rollback',
    'experiment_created', 'experiment_started', 'experiment_stopped',
    'experiment_completed', 'guardrail_autostop'
  )),
  target_type TEXT NOT NULL CHECK (target_type IN ('policy', 'experiment')),
  target_id TEXT NOT NULL,
  before_hash TEXT,
  after_hash TEXT,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 280),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_project_created
  ON audit_events(project_id, created_at DESC);

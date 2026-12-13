/**
 * Stage-4 experiment contracts (ADR-0010 D1/D5).
 *
 * Experiment state machine: draft -> running -> stopped | completed.
 * The control arm is the literal `static:baseline` selector, pinned by a
 * CHECK constraint and never updatable. Guardrails are strict validated
 * JSON; invalid persisted data fails closed (no assignment, and the
 * scheduled sweep stops the experiment).
 */
import type { ModelPool, RouterExperimentCohort } from "@ai-smart-router/shared";

export type ExperimentState = "draft" | "running" | "stopped" | "completed";
export type ExperimentScope = "request" | "session";
export type ExperimentTerminalState = "stopped" | "completed";

export const EXPERIMENT_CONTROL_SELECTOR = "static:baseline";
export const EXPERIMENT_MIN_ALLOCATION_BPS = 1;
/** 9999 keeps the immutable static control arm at >= 1 bps while running. */
export const EXPERIMENT_MAX_ALLOCATION_BPS = 9999;

export interface ExperimentRecord {
  id: string;
  projectId: string;
  pool: ModelPool;
  name: string;
  state: ExperimentState;
  scope: ExperimentScope;
  controlSelector: typeof EXPERIMENT_CONTROL_SELECTOR;
  treatmentPolicyVersion: string;
  treatmentPolicyHash: string;
  allocationBps: number;
  /** Raw guardrails JSON exactly as stored; re-validated on every use. */
  guardrailsText: string;
  createdByKeyId: string | null;
  createdAt: number;
  startedAt: number | null;
  stoppedAt: number | null;
  stoppedReason: string | null;
  updatedAt: number;
}

export interface ExperimentObservationWrite {
  experimentId: string;
  requestId: string;
  projectId: string;
  pool: ModelPool;
  cohort: RouterExperimentCohort;
  policyVersion: string;
  modelAlias: string;
  taskClass: string;
  success: boolean;
  errorCode: string | null;
  durationMs: number;
  estimatedMicrousd: number;
  createdAt: number;
}

export type AuditAction =
  | "policy_draft_created"
  | "policy_published"
  | "policy_rollback"
  | "experiment_created"
  | "experiment_started"
  | "experiment_stopped"
  | "experiment_completed"
  | "guardrail_autostop";

export interface AuditEventWrite {
  id: string;
  projectId: string;
  actorKeyId: string | null;
  actorPseudonym: string;
  action: AuditAction;
  targetType: "policy" | "experiment";
  targetId: string;
  beforeHash: string | null;
  afterHash: string | null;
  reason: string;
  createdAt: number;
}

export interface AuditEventRow
  extends Pick<
    AuditEventWrite,
    "actorPseudonym" | "action" | "targetType" | "targetId" | "beforeHash" | "afterHash" | "reason" | "createdAt"
  > {
  id: string;
}

export interface OutcomeWrite {
  id: string;
  projectId: string;
  requestId: string;
  experimentId: string;
  cohort: RouterExperimentCohort;
  signalType: string;
  reward: number;
  validatorVersion: string;
  idempotencyKey: string | null;
  createdAt: number;
}

export interface StoredOutcome {
  requestId: string;
  signalType: string;
  reward: number;
  validatorVersion: string;
}

/** Strict guardrail thresholds (ADR-0010 D5). Every field is required. */
export interface Guardrails {
  schema: 1;
  /** Minimum observations per required arm before any stop rule fires. */
  minSample: number;
  /** Allowed treatment mean-reward drop below control, in [0,1]. */
  qualityMargin: number;
  /** Allowed treatment error-rate increase over control, in [0,1]. */
  maxErrorRateDelta: number;
  /** Allowed treatment p95 latency increase over control, in percent. */
  maxP95RegressionPct: number;
  /** Absolute estimated spend cap for the treatment arm (micro-USD). */
  treatmentSpendCapMicrousd: number;
}

export const GUARDRAILS_SCHEMA_VERSION = 1;
export const GUARDRAILS_MIN_SAMPLE_MIN = 20;
export const GUARDRAILS_MIN_SAMPLE_MAX = 1_000_000;
export const GUARDRAILS_MAX_PCT = 10_000;
export const GUARDRAILS_MAX_SPEND_MICROUSD = 1_000_000_000_000;

const GUARDRAILS_KEYS = [
  "schema",
  "minSample",
  "qualityMargin",
  "maxErrorRateDelta",
  "maxP95RegressionPct",
  "treatmentSpendCapMicrousd",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function intIn(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= min && value <= max ? value : null;
}

function unitInterval(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value >= 0 && value <= 1 ? value : null;
}

/**
 * Strictly validate guardrails (unknown fields, wrong types, and
 * out-of-range values all reject). Callers treat `null` as fail-closed:
 * assignment stops and the sweep stops the experiment.
 */
export function parseGuardrails(value: unknown): Guardrails | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== GUARDRAILS_KEYS.length) return null;
  for (const key of GUARDRAILS_KEYS) {
    if (!(key in value)) return null;
  }
  if (value.schema !== GUARDRAILS_SCHEMA_VERSION) return null;
  const minSample = intIn(value.minSample, GUARDRAILS_MIN_SAMPLE_MIN, GUARDRAILS_MIN_SAMPLE_MAX);
  const qualityMargin = unitInterval(value.qualityMargin);
  const maxErrorRateDelta = unitInterval(value.maxErrorRateDelta);
  const maxP95RegressionPct = intIn(value.maxP95RegressionPct, 0, GUARDRAILS_MAX_PCT);
  const treatmentSpendCapMicrousd = intIn(
    value.treatmentSpendCapMicrousd,
    1,
    GUARDRAILS_MAX_SPEND_MICROUSD,
  );
  if (
    minSample === null ||
    qualityMargin === null ||
    maxErrorRateDelta === null ||
    maxP95RegressionPct === null ||
    treatmentSpendCapMicrousd === null
  ) {
    return null;
  }
  return {
    schema: GUARDRAILS_SCHEMA_VERSION,
    minSample,
    qualityMargin,
    maxErrorRateDelta,
    maxP95RegressionPct,
    treatmentSpendCapMicrousd,
  };
}

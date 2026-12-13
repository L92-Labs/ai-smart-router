/**
 * Deterministic cohort assignment for online experiments (ADR-0010 D2).
 *
 * Cohort = HMAC-SHA256 under `ROUTER_DERIVATION_KEY` over the canonical
 * tuple [domain, version, projectId, experimentId, subjectId]; the first
 * digest word maps to a 0..9999 bps bucket. Assignment is stable,
 * project-separated, and not caller-selectable. Every degradation path
 * (missing key, invalid experiment, unusable treatment policy) returns
 * `null` = NOT enrolled; header stays `none` and Stage-2 routing is
 * unchanged — invalid persisted data fails closed.
 */
import type { ModelPool, RouterExperimentCohort } from "@ai-smart-router/shared";
import type { ExperimentRecord, ExperimentScope } from "./types";
import { parseGuardrails } from "./types";
import type { ExperimentStore } from "./store";
import type { PolicyAdminStore } from "../admin/store";
import { validatePolicyDocument, type PolicyDocument } from "../routing/policy";
import { policyDocHash } from "../policy/loader";
import { hmacMessage, hmacSha256Hex } from "../util/canonical";

export const COHORT_DOMAIN = "experiment-cohort";
export const COHORT_SCHEMA = "v1";

/** Assigned experiment context for one request. */
export interface ExperimentRequestContext {
  experiment: ExperimentRecord;
  cohort: RouterExperimentCohort;
  /** Validated treatment policy; present only for the treatment arm. */
  treatmentPolicy: PolicyDocument;
}

export interface AssignmentInput {
  experiments: ExperimentStore;
  policyAdmin: PolicyAdminStore;
  projectId: string;
  pool?: ModelPool;
  /** Auto mode selector (`auto:*`); null for static/concrete requests. */
  modeSelector: string | null;
  killSwitch: boolean;
  /** Deterministic feature flags that exclude enrollment (risk/tools). */
  highRisk: boolean;
  tools: boolean;
  /** Server-owned random nonce. Never use a caller-provided request id. */
  requestNonce: string;
  sessionId: string | undefined;
  /** Stable authenticated API-key id; callers cannot choose or rotate it. */
  principalId: string;
  derivationKey: string | undefined;
}

/** Map an HMAC digest word to the stable 0..9999 basis-point bucket. */
export async function cohortBucket(
  derivationKey: string,
  projectId: string,
  experimentId: string,
  subjectId: string,
): Promise<number> {
  const mac = await hmacSha256Hex(
    derivationKey,
    hmacMessage([COHORT_DOMAIN, COHORT_SCHEMA, projectId, experimentId, subjectId]),
  );
  return Number.parseInt(mac.slice(0, 8), 16) % 10_000;
}

/** Treatment iff bucket < treatment allocation bps; otherwise control. */
export function cohortForBucket(allocationBps: number, bucket: number): RouterExperimentCohort {
  return bucket < allocationBps ? "treatment" : "control";
}

/** Subject identity for the experiment scope; null when session is missing. */
export function assignmentSubject(
  scope: ExperimentScope,
  requestNonce: string,
  sessionId: string | undefined,
  principalId: string,
): string | null {
  if (scope === "request") return requestNonce;
  // A caller-provided session id is only a presence marker. Basing the
  // cohort on its value would let an inference client probe ids until it
  // observes the desired disclosed arm. Sticky assignment is therefore
  // anchored to the authenticated credential, which only an admin can
  // rotate; missing session context still falls to control.
  return sessionId === undefined ? null : principalId;
}

/**
 * Resolve the experiment context for a request, or null when the request
 * is not enrolled (ADR-0010 D2):
 *
 * - non-auto selectors, kill switch, high risk, and tool/side-effect
 *   requests are never enrolled;
 * - a session-scoped experiment without a session id falls to CONTROL;
 * - a missing derivation key, an invalid experiment (bad guardrails), or
 *   a treatment policy that is not currently accepted with a matching
 *   canonical hash disables enrollment entirely (fail closed).
 */
export async function resolveRequestExperiment(
  input: AssignmentInput,
): Promise<ExperimentRequestContext | null> {
  const {
    experiments,
    policyAdmin,
    projectId,
    pool = "all",
    modeSelector,
    killSwitch,
    highRisk,
    tools,
    requestNonce,
    sessionId,
    principalId,
    derivationKey,
  } = input;

  if (modeSelector === null || killSwitch || highRisk || tools) return null;
  if (derivationKey === undefined || derivationKey.length === 0) return null;

  let experiment: ExperimentRecord | null = null;
  try {
    experiment = await experiments.findRunning(projectId, pool);
  } catch {
    return null;
  }
  if (experiment === null || experiment.pool !== pool) return null;

  // Fail closed on invalid persisted guardrails: no assignment at all.
  let guardrailsJson: unknown;
  try {
    guardrailsJson = JSON.parse(experiment.guardrailsText) as unknown;
  } catch {
    return null;
  }
  if (parseGuardrails(guardrailsJson) === null) return null;

  // Treatment may use only a currently accepted, hash-matching policy.
  let policyRow;
  try {
    policyRow = await policyAdmin.policyForVersion(projectId, experiment.treatmentPolicyVersion);
  } catch {
    return null;
  }
  if (policyRow === null || policyRow.status !== "accepted") return null;
  let policyJson: unknown;
  try {
    policyJson = JSON.parse(policyRow.documentText) as unknown;
  } catch {
    return null;
  }
  const treatmentPolicy = validatePolicyDocument(policyJson);
  if (treatmentPolicy === null) return null;
  const treatmentHash = await policyDocHash(treatmentPolicy);
  if (treatmentHash !== experiment.treatmentPolicyHash) return null;
  if (treatmentHash !== policyRow.docHash) return null;

  const subject = assignmentSubject(experiment.scope, requestNonce, sessionId, principalId);
  if (subject === null) {
    // Session scope without a session id falls to control.
    return { experiment, cohort: "control", treatmentPolicy };
  }
  const bucket = await cohortBucket(derivationKey, projectId, experiment.id, subject);
  const cohort = cohortForBucket(experiment.allocationBps, bucket);
  return { experiment, cohort, treatmentPolicy };
}

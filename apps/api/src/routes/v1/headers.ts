/**
 * Safe response header helpers for the /v1 surface. Values expose
 * catalog aliases and policy metadata only — never provider
 * credentials, upstream errors, or private routing internals (TRD §5).
 */
import {
  ROUTER_HEADERS,
  experimentHeaderValue,
  type RouterExperimentCohort,
} from "@ai-smart-router/shared";

export interface RouterHeaderFields {
  modelAlias: string;
  reason: string;
  /** Resolved routing policy version (e.g. `v2`), ADR-0008 D2. */
  policyVersion: string;
  /** Router's exact-cache decision: skip | eligible | disabled. */
  cacheStatus: string;
  /** Provider lane that served the request (ADR-0028/0030). */
  lane?: "openrouter" | "openai" | "anthropic" | "zai" | "mistral";
  /** Named routing profile applied to the request (ADR-0031). */
  profile?: string;
  /** Deterministic structural complexity in [0,1]; absent for catalog routes. */
  complexityScore?: number;
  complexityBand?: "efficient" | "balanced" | "frontier";
  mode?: "intelligence" | "balance" | "cost" | "static";
  task?: string;
  taskSubtype?: string;
  /** Bounded metadata: `caller|local:<confidence 0..1>`. */
  classifier?: string;
  fallbackCount?: number;
  contentType?: string;
  /** Experiment enrollment (Stage 4, ADR-0010 D2); absent = `none`. */
  experiment?: { id: string; cohort: RouterExperimentCohort };
  /**
   * Serialized adaptive overlay decision (Stage 5, ADR-0011 D9):
   * `<run>:<segmentPseudonym>:<cohort>:<reason>`, or `none` when off.
   * Metadata-only and never caller-settable (inbound x-router-* is
   * rejected by middleware).
   */
  adaptive?: string;
}

/** Build the standard x-router-* header set for a successful response. */
export function routerHeaders(
  requestId: string,
  fields: RouterHeaderFields,
): Record<string, string> {
  const headers: Record<string, string> = {
    [ROUTER_HEADERS.requestId]: requestId,
    [ROUTER_HEADERS.model]: fields.modelAlias,
    [ROUTER_HEADERS.policyVersion]: fields.policyVersion,
    [ROUTER_HEADERS.reason]: fields.reason,
    [ROUTER_HEADERS.cacheStatus]: fields.cacheStatus,
    [ROUTER_HEADERS.lane]: fields.lane ?? "openrouter",
    [ROUTER_HEADERS.profile]: fields.profile ?? "none",
    [ROUTER_HEADERS.fallbackCount]: String(fields.fallbackCount ?? 0),
    [ROUTER_HEADERS.experiment]: fields.experiment === undefined
      ? "none"
      : experimentHeaderValue(fields.experiment.id, fields.experiment.cohort),
    [ROUTER_HEADERS.complexity]: fields.complexityScore === undefined
      ? "none"
      : fields.complexityScore.toFixed(2),
    [ROUTER_HEADERS.complexityBand]: fields.complexityBand ?? "none",
    [ROUTER_HEADERS.mode]: fields.mode ?? "static",
    [ROUTER_HEADERS.task]: fields.task ?? "none",
    [ROUTER_HEADERS.taskSubtype]: fields.taskSubtype ?? "none",
    [ROUTER_HEADERS.classifier]: fields.classifier ?? "none",
    [ROUTER_HEADERS.adaptive]: fields.adaptive ?? "none",
  };
  if (fields.contentType !== undefined) {
    headers["content-type"] = fields.contentType;
  }
  return headers;
}

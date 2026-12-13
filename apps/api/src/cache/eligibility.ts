/**
 * Exact-response cache eligibility (Stage 2, ADR-0008 D7).
 *
 * Pure decision over (features, policy, caller cache hint): the safe
 * default is SKIP, and the caller can only tighten (`router.cache:
 * "skip"`). Only an ACCEPTED policy may relax a risky category, and only
 * for categories the operator has explicitly marked safe. The derived
 * directives translate to the current official AI Gateway per-request
 * headers in the provider adapter.
 *
 * The custom cache key is an HMAC over project / environment / endpoint
 * / concrete route / canonical request / prompt version / policy
 * version — no raw content or identity (PRD §12).
 */
import type { RouterCacheStatus } from "@ai-smart-router/shared";
import type { UpstreamCacheControl } from "../providers/types";
import type { PolicyDocument } from "../routing/policy";
import type { RequestFeatures } from "../routing/features";
import { hmacMessage, hmacSha256Hex, sha256Hex } from "../util/canonical";
import { AIG_CACHE_TTL_MAX_SECONDS, AIG_CACHE_TTL_MIN_SECONDS } from "../routing/policy";

export interface CacheDecision {
  status: RouterCacheStatus;
  control: UpstreamCacheControl;
}

export interface CacheEligibilityInputs {
  features: RequestFeatures;
  policy: PolicyDocument;
  /** Caller hint; only "skip" is honored (callers cannot force caching). */
  callerCache: "auto" | "skip" | undefined;
}

/**
 * Decide exact-response cache eligibility. Deterministic and total:
 * every feature combination maps to exactly one decision.
 */
export function decideCacheEligibility(inputs: CacheEligibilityInputs): CacheDecision {
  const { features, policy, callerCache } = inputs;
  const rules = policy.cache;

  if (!rules.enabled) {
    return { status: "disabled", control: { mode: "skip" } };
  }
  if (callerCache === "skip") {
    return { status: "skip", control: { mode: "skip" } };
  }

  const blocked =
    (features.personalized && !rules.allow.personalized) ||
    (features.tools && !rules.allow.tools) ||
    (features.riskClass === "high" && !rules.allow.highRisk) ||
    (features.taskClass === "unknown" && !rules.allow.unknownTask) ||
    (!features.deterministic && !rules.allow.nonDeterministic) ||
    (features.streaming && !rules.allow.streaming);

  if (blocked) {
    return { status: "skip", control: { mode: "skip" } };
  }
  return {
    status: "eligible",
    control: { mode: "cache", ttlSeconds: clampTtl(rules.ttlSeconds) },
  };
}

function clampTtl(ttlSeconds: number): number {
  return Math.min(
    AIG_CACHE_TTL_MAX_SECONDS,
    Math.max(AIG_CACHE_TTL_MIN_SECONDS, Math.round(ttlSeconds)),
  );
}

export interface CacheKeyInputs {
  /** Worker secret binding value — used for the HMAC, never stored/logged. */
  derivationKey: string;
  projectId: string;
  environment: string;
  endpoint: string;
  /** Concrete catalog alias of the selected route. */
  routeAlias: string;
  /** Canonical serialization of the exact forwarded request body. */
  canonicalRequest: string;
  policy: PolicyDocument;
}

/**
 * Derive the custom AI Gateway cache key: an HMAC over canonical,
 * structural inputs. The route layer invokes this only when the
 * derivation secret exists; otherwise it forces cache skip so the
 * gateway default-key path is never used (ADR-0008 D7).
 */
export async function deriveCacheKey(inputs: CacheKeyInputs): Promise<string> {
  // The canonical request enters the key as a digest: raw content never
  // appears in the key material (PRD §12).
  const requestDigest = await sha256Hex(inputs.canonicalRequest);
  const message = hmacMessage([
    "aig-cache",
    "v1",
    inputs.projectId,
    inputs.environment,
    inputs.endpoint,
    inputs.routeAlias,
    requestDigest,
    inputs.policy.promptVersion,
    inputs.policy.version,
  ]);
  return (await hmacSha256Hex(inputs.derivationKey, message)).slice(0, 48);
}

/** Attach a derived custom key to an eligible cache decision. */
export function withCacheKey(
  decision: CacheDecision,
  cacheKey: string | undefined,
): CacheDecision {
  if (decision.control.mode !== "cache" || cacheKey === undefined) return decision;
  return { ...decision, control: { ...decision.control, cacheKey } };
}

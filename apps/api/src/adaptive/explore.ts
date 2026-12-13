/**
 * Deterministic, non-caller-steerable holdout and exploration buckets
 * (Stage 5, ADR-0011 D7).
 *
 * Buckets are HMACs under `ROUTER_DERIVATION_KEY` over domain-separated
 * tuples that include a server-owned per-request nonce and the
 * authenticated run id. The caller's `x-request-id`, session id, and any
 * request body value are never inputs, so a client cannot probe its way
 * into a chosen cohort. Holdout keeps a static baseline cohort at the
 * configured bps for the whole deployment; exploration is bounded by its
 * own bps and may only select another accepted-promoted,
 * hard-filter-eligible candidate.
 */
import { hmacMessage, hmacSha256Hex } from "../util/canonical";
import type { ModelPool } from "@ai-smart-router/shared";

export const HOLDOUT_DOMAIN = "adaptive-holdout";
export const EXPLORE_DOMAIN = "adaptive-explore";
export const COHORT_SCHEMA = "v1";
export const CANARY_DOMAIN = "adaptive-pool-canary";

async function bucket(secret: string, parts: readonly string[]): Promise<number> {
  const mac = await hmacSha256Hex(secret, hmacMessage(parts));
  return Number.parseInt(mac.slice(0, 8), 16) % 10_000;
}

/**
 * Holdout bucket for one request. The nonce is generated server-side per
 * request (never derived from caller input); allocation is immutable once
 * the observation is persisted.
 */
export async function holdoutBucket(input: {
  derivationKey: string;
  projectId: string;
  runId: string;
  nonce: string;
  pool?: ModelPool;
}): Promise<number> {
  return bucket(input.derivationKey, [
    HOLDOUT_DOMAIN,
    COHORT_SCHEMA,
    input.projectId,
    input.runId,
    ...(input.pool === undefined || input.pool === "all" ? [] : [input.pool]),
    input.nonce,
  ]);
}

/** A separate, server-owned allocation gate; never based on caller IDs. */
export async function poolCanaryBucket(input: {
  derivationKey: string;
  projectId: string;
  pool: Exclude<ModelPool, "all">;
  runId: string;
  nonce: string;
}): Promise<number> {
  return bucket(input.derivationKey, [
    CANARY_DOMAIN, COHORT_SCHEMA, input.projectId, input.pool, input.runId, input.nonce,
  ]);
}

export function isHoldout(bucket: number, holdoutBps: number): boolean {
  return bucket < holdoutBps;
}

/**
 * Exploration bucket for one request within a confident segment. The
 * segment key is part of the tuple so exploration is spread per segment;
 * the nonce keeps it non-steerable and per-request.
 */
export async function exploreBucket(input: {
  derivationKey: string;
  projectId: string;
  runId: string;
  segmentKey: string;
  nonce: string;
  pool?: ModelPool;
}): Promise<number> {
  return bucket(input.derivationKey, [
    EXPLORE_DOMAIN,
    COHORT_SCHEMA,
    input.projectId,
    input.runId,
    ...(input.pool === undefined || input.pool === "all" ? [] : [input.pool]),
    input.segmentKey,
    input.nonce,
  ]);
}

export function isExplore(bucket: number, explorationBps: number): boolean {
  return bucket < explorationBps;
}

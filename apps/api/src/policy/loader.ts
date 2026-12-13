/**
 * Policy resolution (Stage 2, ADR-0008 D2).
 *
 * Resolution order — every level validates before use:
 *   1. D1 (canonical): latest `accepted` row, hash+version validated on
 *      every resolution;
 *   2. KV snapshot (read-through cache, non-authoritative): only if
 *      snapshot schema + embedded expiry + canonical hash+version match
 *      the D1 accepted head;
 *   3. the compiled default policy (the bootstrap "last accepted"
 *      fallback — never a draft).
 *
 * A stale, missing, or invalid KV snapshot or D1 row can only ever fall
 * DOWN this chain; nothing can promote a draft. The optional KV
 * write-back runs detached (waitUntil) and its failure is harmless.
 */
import type { PolicyStore } from "../db/repositories";
import type { PolicyDocument } from "../routing/policy";
import {
  validatePolicyDocument,
  DEFAULT_POLICY,
} from "../routing/policy";
import { canonicalJson, sha256Hex } from "../util/canonical";

export const POLICY_SNAPSHOT_SCHEMA = 1;
/** Bounded KV snapshot TTL: KV is never authoritative for policy state. */
export const POLICY_SNAPSHOT_TTL_SECONDS = 300;

export type PolicySource = "kv" | "d1" | "default";

export interface ResolvedPolicy {
  policy: PolicyDocument;
  source: PolicySource;
  /** False only when canonical D1 could not be read. */
  authorityHealthy: boolean;
  /** sha256 hex of the canonical document JSON (telemetry-safe). */
  docHash: string;
  /** Detached KV snapshot write-back after a D1 hit; never blocks. */
  snapshotWrite?: Promise<void>;
}

interface PolicySnapshot {
  schema: number;
  expiresAtMs: number;
  policyVersion: string;
  docHash: string;
  document: unknown;
}

function snapshotKey(projectId: string): string {
  return `policy|v${POLICY_SNAPSHOT_SCHEMA}|${projectId}|latest`;
}

/**
 * KV snapshot key for a project's accepted policy (Stage 4 admin
 * invalidation target). Exported so publication can delete exactly the
 * key the read-through path would use.
 */
export function policySnapshotKey(projectId: string): string {
  return snapshotKey(projectId);
}

/** Hash a validated policy document canonically. */
export async function policyDocHash(policy: PolicyDocument): Promise<string> {
  return sha256Hex(canonicalJson(policy));
}

/** Build the (validated) KV snapshot value for an accepted policy. */
async function buildSnapshot(policy: PolicyDocument): Promise<string> {
  const now = Date.now();
  const snapshot: PolicySnapshot = {
    schema: POLICY_SNAPSHOT_SCHEMA,
    expiresAtMs: now + POLICY_SNAPSHOT_TTL_SECONDS * 1000,
    policyVersion: policy.version,
    docHash: await policyDocHash(policy),
    document: policy,
  };
  return JSON.stringify(snapshot);
}

/** Validate a parsed snapshot: shape, version agreement, and doc hash. */
async function validateSnapshot(parsed: unknown, nowMs: number): Promise<PolicyDocument | null> {
  if (typeof parsed !== "object" || parsed === null) return null;
  const snap = parsed as Partial<PolicySnapshot>;
  if (snap.schema !== POLICY_SNAPSHOT_SCHEMA) return null;
  if (typeof snap.expiresAtMs !== "number" || !Number.isFinite(snap.expiresAtMs)) return null;
  if (snap.expiresAtMs <= nowMs) return null;
  if (typeof snap.policyVersion !== "string" || typeof snap.docHash !== "string") return null;
  const policy = validatePolicyDocument(snap.document);
  if (policy === null || policy.version !== snap.policyVersion) return null;
  const hash = await policyDocHash(policy);
  if (hash !== snap.docHash) return null;
  return policy;
}

export interface PolicyResolutionInputs {
  kv: KVNamespace;
  policies: PolicyStore;
  projectId: string;
}

/**
 * Resolve the effective policy for a project. Never throws: any storage
 * or validation failure degrades to the compiled default and marks the
 * canonical authority unhealthy so high-integrity background work can retry.
 */
export async function resolvePolicy(
  inputs: PolicyResolutionInputs,
): Promise<ResolvedPolicy> {
  const { kv, policies, projectId } = inputs;
  const nowMs = Date.now();

  // Canonical D1 accepted row MUST be consulted on every resolution.
  let d1Policy: PolicyDocument | null = null;
  let d1Hash: string | null = null;
  let authorityHealthy = false;
  try {
    const row = await policies.findAcceptedPolicy(projectId);
    authorityHealthy = row === null;
    if (row !== null) {
      const parsed = validatePolicyDocument(JSON.parse(row.documentText) as unknown);
      const hash = parsed === null ? null : await policyDocHash(parsed);
      if (parsed !== null && hash !== null && hash === row.docHash && parsed.version === row.version) {
        d1Policy = parsed;
        d1Hash = hash;
        authorityHealthy = true;
      }
    }
  } catch {
    d1Policy = null;
    d1Hash = null;
  }

  // 1. KV snapshot (non-authoritative read-through), only when it matches
  // the canonical D1 accepted head version+hash and its embedded expiry.
  if (d1Policy !== null && d1Hash !== null) {
    try {
      const raw = await kv.get(snapshotKey(projectId));
      if (raw !== null) {
        const policy = await validateSnapshot(JSON.parse(raw) as unknown, nowMs);
        if (
          policy !== null &&
          policy.version === d1Policy.version &&
          (await policyDocHash(policy)) === d1Hash
        ) {
          return { policy, source: "kv", docHash: d1Hash, authorityHealthy };
        }
      }
    } catch {
      // KV unreadable/invalid: fall through to D1.
    }
  }

  // 2. D1 canonical accepted row.
  if (d1Policy !== null && d1Hash !== null) {
    const snapshot = await buildSnapshot(d1Policy);
    const snapshotWrite = kv
      .put(snapshotKey(projectId), snapshot, {
        expirationTtl: POLICY_SNAPSHOT_TTL_SECONDS,
      })
      .then(() => undefined)
      .catch(() => undefined);
    return { policy: d1Policy, source: "d1", docHash: d1Hash, authorityHealthy, snapshotWrite };
  }

  // 3. Compiled default (bootstrap "last accepted" policy).
  return {
    policy: DEFAULT_POLICY,
    source: "default",
    authorityHealthy,
    docHash: await policyDocHash(DEFAULT_POLICY),
  };
}

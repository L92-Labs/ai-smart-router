/**
 * Conversation affinity over KV (Stage 2, ADR-0008 D6).
 *
 * The KV key is an HMAC-SHA256 over the authenticated project,
 * environment, validated session id, endpoint, mode, and policy major
 * version — raw session ids, prompts, and secrets never appear in keys,
 * values, or logs. The value stores only a concrete catalog route plus
 * expiry/schema/policy identifiers. KV is best-effort: any failure
 * degrades to "no affinity" without touching the routing outcome.
 *
 * Mode and policy major are part of the key, so a mode change or policy
 * major bump is a natural miss. A stored alias is honored only if it
 * still passes the CURRENT hard filters and allowlist (validated by the
 * caller via the routing engine).
 */
import { hmacMessage, hmacSha256Hex, policyMajorVersion } from "../util/canonical";

export const AFFINITY_SCHEMA = 1;

export interface AffinityValue {
  schema: number;
  /** Concrete catalog alias actually served. */
  alias: string;
  policyVersion: string;
  /** Epoch ms after which the entry is meaningless. */
  expiresAtMs: number;
}

export interface AffinityContext {
  /** Worker secret binding name only — the value never leaves HMACs. */
  derivationKey: string;
  projectId: string;
  environment: string;
  sessionId: string;
  endpoint: string;
  /** Requested mode selector (e.g. `auto:balance`). */
  mode: string;
  policyVersion: string;
}

/** Derive the (opaque) KV key for an affinity context. */
export async function affinityKey(ctx: AffinityContext): Promise<string> {
  const major = policyMajorVersion(ctx.policyVersion);
  const message = hmacMessage([
    "affinity",
    `v${AFFINITY_SCHEMA}`,
    ctx.projectId,
    ctx.environment,
    ctx.sessionId,
    ctx.endpoint,
    ctx.mode,
    `v${major ?? 0}`,
  ]);
  const mac = await hmacSha256Hex(ctx.derivationKey, message);
  return `affinity|v${AFFINITY_SCHEMA}|${mac.slice(0, 32)}`;
}

/** Serialize an affinity value for KV. */
export function encodeAffinity(value: AffinityValue): string {
  return JSON.stringify(value);
}

/**
 * Parse + validate a stored affinity value. Returns null for anything
 * malformed, schema-mismatched, or expired (checked against `nowMs`).
 */
export function decodeAffinity(raw: string | null, nowMs: number): AffinityValue | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const value = parsed as Partial<AffinityValue>;
  if (value.schema !== AFFINITY_SCHEMA) return null;
  if (typeof value.alias !== "string" || value.alias.length === 0 || value.alias.length > 128) {
    return null;
  }
  if (typeof value.policyVersion !== "string" || policyMajorVersion(value.policyVersion) === null) {
    return null;
  }
  if (typeof value.expiresAtMs !== "number" || !Number.isFinite(value.expiresAtMs)) return null;
  if (value.expiresAtMs <= nowMs) return null;
  return {
    schema: AFFINITY_SCHEMA,
    alias: value.alias,
    policyVersion: value.policyVersion,
    expiresAtMs: value.expiresAtMs,
  };
}

/** Persist the actually-served route (post-commit, via waitUntil). */
export async function writeAffinity(
  kv: KVNamespace,
  key: string,
  alias: string,
  policyVersion: string,
  ttlSeconds: number,
  nowMs: number,
): Promise<void> {
  const value: AffinityValue = {
    schema: AFFINITY_SCHEMA,
    alias,
    policyVersion,
    expiresAtMs: nowMs + ttlSeconds * 1000,
  };
  await kv.put(key, encodeAffinity(value), { expirationTtl: ttlSeconds });
}

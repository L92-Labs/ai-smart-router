/**
 * Canonical JSON serialization and Web Crypto helpers shared by policy
 * hashing, KV affinity keys, and AI Gateway cache-key derivation
 * (ADR-0008 D2/D6/D7). Everything here is deterministic and
 * content-agnostic: values are serialized structurally, never logged.
 */

/**
 * Canonical JSON: object keys sorted ascending (UTF-16 code units),
 * arrays preserved in order, `undefined` values dropped, numbers via
 * `JSON.stringify`. Deterministic for structurally equal values.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return serializeScalar(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
}

function serializeScalar(value: unknown): string {
  if (value === undefined) return "null";
  return JSON.stringify(value) ?? "null";
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** SHA-256 digest of the UTF-8 encoding of `input`, hex encoded. */
export async function sha256Hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
}

/**
 * HMAC-SHA256 of `message` under the UTF-8 encoding of `secret`, hex
 * encoded. Used for KV affinity keys and gateway cache keys — the secret
 * is a Worker secret binding and the message is canonical, structured,
 * and free of raw prompts (ADR-0008 D6/D7).
 */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toHex(sig);
}

/** Join labeled parts into the canonical HMAC message form. */
export function hmacMessage(parts: readonly string[]): string {
  return canonicalJson(parts);
}

/** Parse a policy version string (`v<seq>`) into its major number. */
export function policyMajorVersion(version: string): number | null {
  const match = /^v([0-9]+)$/.exec(version);
  if (match === null) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Stable opaque pseudonym for an internal identifier (first 8 bytes of
 * its SHA-256, hex). Used for project and actor pseudonyms in logs,
 * telemetry, and audit rows — the raw id never appears there.
 */
export async function pseudonymHex16(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest).subarray(0, 8);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

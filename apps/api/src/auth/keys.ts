/**
 * Project API key format, hashing, and constant-time verification.
 *
 * Key shape: `asr_<prefix>_<secret>` where the prefix is a non-secret
 * 10-char lookup handle and the secret is 32 random bytes, base64url.
 * D1 stores only the prefix plus a salted SHA-256 hash of the secret —
 * the original key is never persisted (TRD §5 authentication).
 */

const PREFIX_PATTERN = "[a-z0-9]{10}";
const SECRET_PATTERN = "[A-Za-z0-9_-]{43}";
const KEY_RE = new RegExp(`^asr_${PREFIX_PATTERN}_${SECRET_PATTERN}$`);

export interface ParsedProjectKey {
  prefix: string;
  secret: string;
}

/** Parse a raw bearer token into prefix + secret; null when malformed. */
export function parseProjectKey(raw: string | null | undefined): ParsedProjectKey | null {
  if (typeof raw !== "string" || !KEY_RE.test(raw)) return null;
  // Fixed offsets: the secret is base64url and may itself contain "_".
  return { prefix: raw.slice(4, 14), secret: raw.slice(15) };
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function randomBase64Url(bytes: number): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let bin = "";
  for (const b of raw) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomPrefix(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

/** Fresh 16-byte salt, hex encoded. */
export function newSaltHex(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * Salted key hash: SHA-256 over `salt + "." + secret`, hex encoded.
 * Uses Web Crypto only (Workers-compatible).
 */
export async function hashKeySecret(saltHex: string, secret: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${saltHex}.${secret}`),
  );
  return toHex(digest);
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Constant-time equality of two hex digests. Compares fixed-length byte
 * arrays with an XOR accumulator; differing lengths fail fast (length is
 * not secret).
 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  const left = hexToBytes(a);
  const right = hexToBytes(b);
  if (left === null || right === null || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export interface GeneratedProjectKey {
  /** Full key to hand to the caller exactly once. */
  full: string;
  prefix: string;
  secret: string;
  salt: string;
  hash: string;
}

/** Generate a new project key plus its persisted lookup/hash material. */
export async function generateProjectKey(): Promise<GeneratedProjectKey> {
  const prefix = randomPrefix();
  const secret = randomBase64Url(32);
  const salt = newSaltHex();
  const hash = await hashKeySecret(salt, secret);
  return { full: `asr_${prefix}_${secret}`, prefix, secret, salt, hash };
}

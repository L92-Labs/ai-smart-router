/** Opt-in application-layer AES-GCM encryption for Stage-3 R2 artifacts. */
import { SHADOW_CAPTURE_MAX_BYTES, type ShadowQueueMessage } from "./types";

export const SHADOW_CAPTURE_ENCRYPTION_VERSION = 1;
const IV_BYTES = 12;

export interface ShadowCapturePayload {
  schema: 1;
  request: ShadowQueueMessage["request"];
  primary_completion?: string;
  shadow_completion: string;
}

async function captureKey(secret: string, usage: Array<"encrypt" | "decrypt">): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, usage);
}

/** Binary envelope: one version byte, 12-byte IV, then AES-GCM ciphertext/tag. */
export async function encryptShadowCapture(
  secret: string,
  payload: ShadowCapturePayload,
  associatedId?: string,
): Promise<Uint8Array | null> {
  if (secret.length === 0) return null;
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  if (plaintext.byteLength > SHADOW_CAPTURE_MAX_BYTES) return null;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await captureKey(secret, ["encrypt"]);
  const additionalData = associatedId === undefined
    ? undefined
    : new TextEncoder().encode(associatedId);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    plaintext,
  ));
  const envelope = new Uint8Array(1 + IV_BYTES + encrypted.byteLength);
  envelope[0] = SHADOW_CAPTURE_ENCRYPTION_VERSION;
  envelope.set(iv, 1);
  envelope.set(encrypted, 1 + IV_BYTES);
  return envelope;
}

/** Test/audit helper; production request paths never decrypt artifacts. */
export async function decryptShadowCapture(
  secret: string,
  envelope: Uint8Array,
  associatedId?: string,
): Promise<ShadowCapturePayload | null> {
  if (envelope.byteLength <= 1 + IV_BYTES || envelope[0] !== SHADOW_CAPTURE_ENCRYPTION_VERSION) {
    return null;
  }
  try {
    const key = await captureKey(secret, ["decrypt"]);
    const iv = envelope.slice(1, 1 + IV_BYTES);
    const ciphertext = envelope.slice(1 + IV_BYTES);
    const additionalData = associatedId === undefined
      ? undefined
      : new TextEncoder().encode(associatedId);
    const clear = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData },
      key,
      ciphertext,
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(clear));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const value = parsed as Partial<ShadowCapturePayload>;
    if (value.schema !== 1 || typeof value.shadow_completion !== "string" || value.request === undefined) {
      return null;
    }
    return {
      schema: 1,
      request: value.request,
      shadow_completion: value.shadow_completion,
      ...(typeof value.primary_completion === "string"
        ? { primary_completion: value.primary_completion }
        : {}),
    };
  } catch {
    return null;
  }
}

export function shadowCaptureR2Key(jobId: string): string {
  return `shadow/v1/${jobId}.bin`;
}

export async function putEncryptedShadowCapture(
  bucket: R2Bucket,
  secret: string,
  jobId: string,
  payload: ShadowCapturePayload,
  expiresAtMs: number,
): Promise<{ r2Key: string; encryptionVersion: number } | null> {
  const encrypted = await encryptShadowCapture(secret, payload, jobId);
  if (encrypted === null) return null;
  const r2Key = shadowCaptureR2Key(jobId);
  await bucket.put(r2Key, encrypted, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: {
      schema: "shadow-capture-1",
      encryption: "AES-256-GCM",
      expires_at_ms: String(expiresAtMs),
    },
  });
  return { r2Key, encryptionVersion: SHADOW_CAPTURE_ENCRYPTION_VERSION };
}

/**
 * Request-body reading with strict media-type and byte-cap enforcement
 * (TRD §6 step 2). Shared by the chat, feedback, and admin surfaces so
 * every body enters the pipeline through the same bounded door.
 */
import { RouterError } from "../errors";

/**
 * Exact media-type check: `application/json` optionally followed by
 * parameters (`; charset=utf-8`). Substring matching would also accept
 * hostile values like `text/x-application/jsonp`.
 */
export function isApplicationJson(contentType: string): boolean {
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

/** Whole decimal byte counts only: "100", not "100abc" or "1e3". */
const DECIMAL_RE = /^[0-9]+$/;

/** Read the request body enforcing the byte cap before parsing. */
export async function readBodyCapped(req: Request, maxBytes: number): Promise<string> {
  const contentLength = req.headers.get("content-length");
  if (contentLength !== null) {
    // parseInt-style prefix parsing would accept "50abc" as 50; a
    // content-length that is not a whole decimal string is a malformed
    // header and fails validation instead of being guessed at.
    if (!DECIMAL_RE.test(contentLength)) {
      throw new RouterError("router_validation_failed", "content-length must be a decimal byte count");
    }
    const declared = Number(contentLength);
    // A digit string beyond the safe-integer range parses to Infinity
    // or an imprecise float; either way it is unsafe to compare and
    // must fail closed before any body byte is read.
    if (!Number.isSafeInteger(declared)) {
      throw new RouterError("router_validation_failed", "content-length is not a safe finite byte count");
    }
    if (declared > maxBytes) {
      throw new RouterError("router_request_too_large", "request body exceeds the configured limit");
    }
  }
  const reader = req.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new RouterError("router_request_too_large", "request body exceeds the configured limit");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Parse a capped body as JSON, mapping parse failures to a RouterError. */
export async function readJsonBody(req: Request, maxBytes: number): Promise<unknown> {
  const raw = await readBodyCapped(req, maxBytes);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new RouterError("router_validation_failed", "request body is not valid JSON");
  }
}

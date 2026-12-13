/**
 * Provider adapter contract. Adapters own provider transport: URL
 * construction from the compiled catalog + environment, credential
 * injection, deadlines, and error mapping to stable RouterErrors.
 * Streaming responses must be returned as pass-through bodies — the
 * adapter never buffers a committed stream (TRD §6 step 12).
 */
import { RouterError } from "../errors";

export interface UpstreamChatRequest {
  /** Catalog-resolved upstream model id (e.g. `openai/gpt-6.2-sol`). */
  upstreamModel: string;
  /** Serialized, router-sanitized JSON body. */
  body: string;
  stream: boolean;
  /**
   * Catalog output ceiling for the selected route. The Anthropic lane
   * requires `max_tokens`; when the caller sent none, this default is
   * translated into it (never above the route's own ceiling).
   */
  maxOutputTokensDefault?: number;
  /**
   * Router-derived AI Gateway exact-response cache control (Stage 2,
   * ADR-0008 D7). Absent means "skip" — the safe default.
   */
  cacheControl?: UpstreamCacheControl;
}

export interface UpstreamDeadlineOptions {
  totalTimeoutMs: number;
  firstByteTimeoutMs: number;
  idleTimeoutMs: number;
}

/**
 * Exact-response cache directives the adapter translates into the current
 * official AI Gateway per-request headers: `cf-aig-skip-cache`,
 * `cf-aig-cache-ttl`, `cf-aig-cache-key` (TTL clamped to the documented
 * 60 s – 1 month range upstream of this type).
 */
export type UpstreamCacheControl =
  | { mode: "skip" }
  | { mode: "cache"; ttlSeconds: number; cacheKey?: string };

export interface ProviderAdapter {
  readonly name: string;
  /**
   * Perform one chat completion call. Non-2xx upstream responses and
   * transport failures throw RouterError (`router_upstream_failure` /
   * `router_upstream_timeout`); success returns the upstream Response
   * with a watchdog-wrapped, un-buffered body.
   */
  chat(req: UpstreamChatRequest, opts: UpstreamDeadlineOptions): Promise<Response>;
}

/**
 * Upstream HTTP statuses the router treats as RETRYABLE on another
 * candidate (ADR-0008 D5): rate limiting, request timeout, and the
 * selected transient 5xx class. 501 (not implemented) and every other
 * 4xx are never retried — they are deterministic rejections.
 */
const RETRYABLE_UPSTREAM_STATUSES: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504,
]);

/** Classify an upstream HTTP status for retryability. */
export function isRetryableUpstreamStatus(status: number): boolean {
  return RETRYABLE_UPSTREAM_STATUSES.has(status);
}

/**
 * Transport-level upstream failure carrying the upstream status (when a
 * response was received) and a retryability classification. The
 * caller-visible error envelope is unchanged — this subclass exists so
 * the Stage-2 fallback loop can advance candidates deterministically
 * without string-matching error messages.
 */
export class UpstreamCallError extends RouterError {
  readonly upstreamStatus: number | null;
  readonly retryable: boolean;

  constructor(
    code: "router_upstream_failure" | "router_upstream_timeout",
    message: string,
    opts: { upstreamStatus?: number; retryable: boolean },
  ) {
    super(code, message);
    this.name = "UpstreamCallError";
    this.upstreamStatus = opts.upstreamStatus ?? null;
    this.retryable = opts.retryable;
  }
}

/**
 * True when a thrown error is a retryable upstream failure that may
 * advance the fallback plan (pre-commit only). Auth, validation, policy,
 * and budget failures are never retryable, and neither are
 * non-retryable upstream statuses (ADR-0008 D5).
 */
export function isRetryableUpstreamFailure(err: unknown): err is UpstreamCallError {
  return err instanceof UpstreamCallError && err.retryable;
}

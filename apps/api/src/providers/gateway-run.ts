/**
 * Shared Cloudflare AI Gateway execution skeleton (ADR-0028).
 *
 * Every provider lane routes through the same binding call:
 *   await env.AI.gateway(gatewayId).run({ provider, endpoint, headers, query })
 *
 * The binding authenticates the same-account Worker to an authenticated
 * gateway — no account id or AI Gateway bearer token is deployed to the
 * Worker. Provider credentials are injected per lane by the adapter as
 * the header each provider documents (bearer for OpenAI/OpenRouter,
 * `x-api-key` for Anthropic) and never appear in responses or logs.
 *
 * Deadlines run in two phases (identical to the original Stage-1
 * adapter):
 *  1. Fetch (headers) phase — `firstByteTimeoutMs` and `totalTimeoutMs`
 *     abort the fetch until response headers arrive; both timers are
 *     cleared the moment headers land so a slow body is never killed by
 *     a stale fetch timer.
 *  2. Stream phase — the watchdog enforces the *remaining* first-byte
 *     and total budgets (measured from request start), plus a per-chunk
 *     idle budget; expiry aborts the underlying fetch.
 */
import { RouterError } from "../errors";
import { validateRouterEnv } from "../env";
import type { AppEnv } from "../config";
import {
  isRetryableUpstreamStatus,
  UpstreamCallError,
  type UpstreamCacheControl,
} from "./types";
import { attachStreamWatchdog, type WatchdogCause } from "./watchdog";

export const AIG_SKIP_CACHE_HEADER = "cf-aig-skip-cache";
export const AIG_CACHE_TTL_HEADER = "cf-aig-cache-ttl";
export const AIG_CACHE_KEY_HEADER = "cf-aig-cache-key";
export const AIG_LOG_ID_HEADER = "cf-aig-log-id";
export const AIG_CACHE_STATUS_HEADER = "cf-aig-cache-status";
export const OPENROUTER_GENERATION_ID_HEADER = "x-generation-id";

/** Documented AI Gateway cache TTL bounds (60 s through one month). */
export const AIG_CACHE_TTL_MIN_SECONDS = 60;
export const AIG_CACHE_TTL_MAX_SECONDS = 2_592_000;

/**
 * Translate router cache control into AI Gateway request headers. The
 * safe default is skip; a cacheable request carries a clamped TTL and,
 * when derivable, an HMAC custom key (ADR-0008 D7).
 */
export function aigCacheHeaders(
  control: UpstreamCacheControl | undefined,
): Record<string, string> {
  if (control === undefined || control.mode === "skip") {
    return { [AIG_SKIP_CACHE_HEADER]: "true" };
  }
  const ttl = Math.min(
    AIG_CACHE_TTL_MAX_SECONDS,
    Math.max(AIG_CACHE_TTL_MIN_SECONDS, Math.round(control.ttlSeconds)),
  );
  const headers: Record<string, string> = { [AIG_CACHE_TTL_HEADER]: String(ttl) };
  if (control.cacheKey !== undefined) headers[AIG_CACHE_KEY_HEADER] = control.cacheKey;
  return headers;
}

/**
 * Provider lanes behind one authenticated gateway (ADR-0028).
 * `openrouter` is the Stage-1 fail-safe lane; the direct lanes use the
 * provider's own API surface through its gateway mount.
 */
export type GatewayProviderName = "openrouter" | "openai" | "anthropic" | "mistral";

export interface AIGatewayRunRequest {
  readonly provider: GatewayProviderName;
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly query: unknown;
}

export type AIGatewayRun = (
  request: AIGatewayRunRequest,
  options: { readonly signal: AbortSignal },
) => Promise<Response>;

/** Response headers that are safe to surface to callers and telemetry. */
function safeResponseHeaders(headers: Headers): Headers {
  const safe = new Headers({
    "content-type": headers.get("content-type") ?? "application/json",
  });
  for (const name of [AIG_LOG_ID_HEADER, AIG_CACHE_STATUS_HEADER, OPENROUTER_GENERATION_ID_HEADER]) {
    const value = headers.get(name);
    if (value !== null) safe.set(name, value);
  }
  return safe;
}

export interface GatewayCallOptions {
  readonly provider: GatewayProviderName;
  readonly endpoint: string;
  /** Provider credential header(s); authorization is never logged. */
  readonly providerHeaders: Readonly<Record<string, string>>;
  readonly query: unknown;
  readonly cacheControl?: UpstreamCacheControl;
}

/**
 * Execute one gateway-mediated provider call with the shared deadline,
 * watchdog, and error-envelope contract. Non-2xx upstream responses and
 * transport failures throw RouterError; success returns an un-buffered,
 * watchdog-wrapped Response.
 */
export async function runViaGateway(
  env: AppEnv,
  injectedRun: AIGatewayRun | undefined,
  call: GatewayCallOptions,
  opts: { totalTimeoutMs: number; firstByteTimeoutMs: number; idleTimeoutMs: number },
): Promise<Response> {
  const validation = validateRouterEnv(env);
  if (!validation.ok) {
    throw new RouterError("router_config_error", "router environment misconfigured");
  }
  const cfg = validation.config;
  if (env.AI === undefined || typeof env.AI.gateway !== "function") {
    throw new RouterError("router_config_error", "AI Gateway binding is not configured");
  }

  let gateway: AiGateway;
  try {
    gateway = env.AI.gateway(cfg.gatewayId);
  } catch {
    throw new RouterError("router_config_error", "AI Gateway binding is not configured");
  }
  const run: AIGatewayRun =
    injectedRun ??
    ((request, options) => gateway.run(request, { signal: options.signal }));
  const startedAt = Date.now();
  const controller = new AbortController();
  let fetchCause: WatchdogCause | null = null;
  const totalTimer = setTimeout(() => {
    fetchCause = "total";
    controller.abort();
  }, opts.totalTimeoutMs);
  const firstByteTimer = setTimeout(() => {
    fetchCause = "first_byte";
    controller.abort();
  }, opts.firstByteTimeoutMs);
  const clearFetchTimers = (): void => {
    clearTimeout(totalTimer);
    clearTimeout(firstByteTimer);
  };

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...call.providerHeaders,
    ...aigCacheHeaders(call.cacheControl),
  };

  let res: Response;
  try {
    res = await run(
      {
        provider: call.provider,
        endpoint: call.endpoint,
        headers,
        query: call.query,
      },
      { signal: controller.signal },
    );
  } catch {
    clearFetchTimers();
    if (fetchCause !== null || controller.signal.aborted) {
      // Watchdog timeouts are retryable on another candidate: the
      // current one demonstrably missed its deadline (ADR-0008 D5).
      throw new UpstreamCallError(
        "router_upstream_timeout",
        `upstream timeout (${fetchCause ?? "unknown"})`,
        { retryable: true },
      );
    }
    throw new UpstreamCallError("router_upstream_failure", "upstream provider request failed", {
      retryable: true,
    });
  }
  // Headers are in: the fetch-phase timers must never fire again, or
  // a healthy long stream would be aborted by a stale first-byte /
  // total timer (stream deadlines are the watchdog's job below).
  clearFetchTimers();

  if (res.status < 200 || res.status >= 300) {
    // Consume and discard the provider body: provider errors are
    // never proxied to callers (TRD §5 error envelope). Only the
    // classified retryable status set may advance the fallback plan.
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamCallError("router_upstream_failure", "upstream provider request failed", {
      upstreamStatus: res.status,
      retryable: isRetryableUpstreamStatus(res.status),
    });
  }

  if (res.body === null) {
    return new Response(null, {
      status: res.status,
      headers: safeResponseHeaders(res.headers),
    });
  }

  // Stream phase: enforce the budgets REMAINING from request start so
  // a slow header phase cannot extend the caller's total deadline.
  // (fetch bodies are byte streams; the generated Response body type
  // is unparameterized, hence the explicit widening.)
  const elapsed = Date.now() - startedAt;
  const wrapped = attachStreamWatchdog(res.body as ReadableStream<Uint8Array>, {
    firstByteTimeoutMs: Math.max(0, opts.firstByteTimeoutMs - elapsed),
    idleTimeoutMs: opts.idleTimeoutMs,
    totalTimeoutMs: Math.max(0, opts.totalTimeoutMs - elapsed),
    onTimeout: () => {
      controller.abort();
    },
  });

  return new Response(wrapped, {
    status: res.status,
    headers: safeResponseHeaders(res.headers),
  });
}

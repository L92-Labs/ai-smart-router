/**
 * Z.AI GLM Coding Plan lane (ADR-0030) — direct Worker fetch.
 *
 * The GLM Coding Plan exposes ONLY the OpenAI Chat Completion-compatible
 * protocol (`https://api.z.ai/api/coding/paas/v4`) for plan keys, and
 * Cloudflare AI Gateway has no Z.AI provider mount — so this lane calls
 * the provider directly from the Worker while keeping the same deadline,
 * watchdog, and error-envelope contract as the gateway lanes:
 *
 *  1. Fetch (headers) phase — total/first-byte timers abort the fetch;
 *  2. Stream phase — `attachStreamWatchdog` enforces the REMAINING
 *     budgets plus the per-chunk idle budget.
 *
 * The forward body is already OpenAI-shaped (lane shaping in
 * `buildForwardBody` adds the catalog-owned `thinking` + `reasoning_effort`
 * preset). Responses are OpenAI-compatible and pass through; provider
 * errors are consumed and mapped exactly like the gateway lanes
 * (`UpstreamCallError`, retryable-status classification). The
 * `ZAI_CODING_PLAN_API_KEY` Worker secret never appears in responses
 * or logs.
 */
import { RouterError } from "../errors";
import { validateRouterEnv } from "../env";
import type { AppEnv } from "../config";
import {
  isRetryableUpstreamStatus,
  UpstreamCallError,
  type ProviderAdapter,
  type UpstreamChatRequest,
  type UpstreamDeadlineOptions,
} from "./types";
import { attachStreamWatchdog } from "./watchdog";
import { AIG_LOG_ID_HEADER, AIG_CACHE_STATUS_HEADER } from "./gateway-run";

/** GLM Coding Plan OpenAI-compatible base (the plan key surface). */
export const ZAI_CODING_PLAN_BASE_URL = "https://api.z.ai/api/coding/paas/v4";

function safeResponseHeaders(headers: Headers): Headers {
  const safe = new Headers({
    "content-type": headers.get("content-type") ?? "application/json",
  });
  for (const name of [AIG_LOG_ID_HEADER, AIG_CACHE_STATUS_HEADER, "x-request-id"]) {
    const value = headers.get(name);
    if (value !== null) safe.set(name, value);
  }
  return safe;
}

export class ZaiCodingPlanAdapter implements ProviderAdapter {
  readonly name = "zai-coding-plan";

  constructor(
    private readonly env: AppEnv,
    private readonly injectedFetch?: typeof fetch,
  ) {}

  private fetchImpl(): typeof fetch {
    return this.injectedFetch ?? fetch;
  }

  async chat(req: UpstreamChatRequest, opts: UpstreamDeadlineOptions): Promise<Response> {
    const validation = validateRouterEnv(this.env);
    if (!validation.ok) {
      throw new RouterError("router_config_error", "router environment misconfigured");
    }
    if (!validation.config.zaiKeyPresent || this.env.ZAI_CODING_PLAN_API_KEY === undefined) {
      throw new RouterError("router_config_error", "provider credential is not configured");
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const totalTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, opts.totalTimeoutMs);
    const firstByteTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, opts.firstByteTimeoutMs);
    const clearFetchTimers = (): void => {
      clearTimeout(totalTimer);
      clearTimeout(firstByteTimer);
    };

    let res: Response;
    try {
      res = await this.fetchImpl()(`${ZAI_CODING_PLAN_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.env.ZAI_CODING_PLAN_API_KEY}`,
          "content-type": "application/json",
        },
        body: req.body,
        signal: controller.signal,
      });
    } catch {
      clearFetchTimers();
      if (timedOut || controller.signal.aborted) {
        throw new UpstreamCallError(
          "router_upstream_timeout",
          `upstream timeout (${timedOut ? "deadline" : "aborted"})`,
          { retryable: true },
        );
      }
      throw new UpstreamCallError("router_upstream_failure", "upstream provider request failed", {
        retryable: true,
      });
    }
    clearFetchTimers();

    if (res.status < 200 || res.status >= 300) {
      // Provider errors are never proxied to callers; only the
      // classified retryable set may advance the fallback plan.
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

    // Stream phase: enforce the REMAINING budgets from request start.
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
}

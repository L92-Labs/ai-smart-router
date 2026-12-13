/**
 * OpenRouter through Cloudflare AI Gateway — the Stage 1 BYOK adapter
 * and the fail-safe provider lane (ADR-0028).
 *
 * Credential and deadline handling is shared with the direct OpenAI and
 * Anthropic lanes in `gateway-run.ts`; this adapter contributes the
 * OpenRouter bearer token and the `v1/chat/completions` endpoint.
 *
 * `OPENROUTER_API_KEY` is injected here as a bearer token and never
 * appears in responses or logs. Exact response caching is a Stage-2
 * policy decision (ADR-0008 D7): the adapter forwards the router-derived
 * cache control and skips the cache whenever no eligible decision was
 * derived.
 */
import { RouterError } from "../errors";
import { validateRouterEnv } from "../env";
import type { AppEnv } from "../config";
import type {
  ProviderAdapter,
  UpstreamChatRequest,
  UpstreamDeadlineOptions,
} from "./types";
import {
  AIG_CACHE_KEY_HEADER,
  AIG_CACHE_STATUS_HEADER,
  AIG_CACHE_TTL_HEADER,
  AIG_LOG_ID_HEADER,
  AIG_SKIP_CACHE_HEADER,
  OPENROUTER_GENERATION_ID_HEADER,
  aigCacheHeaders,
  runViaGateway,
  type AIGatewayRun,
  type AIGatewayRunRequest,
} from "./gateway-run";

export {
  AIG_SKIP_CACHE_HEADER,
  AIG_CACHE_TTL_HEADER,
  AIG_CACHE_KEY_HEADER,
  AIG_LOG_ID_HEADER,
  AIG_CACHE_STATUS_HEADER,
  OPENROUTER_GENERATION_ID_HEADER,
  aigCacheHeaders,
  type AIGatewayRun,
  type AIGatewayRunRequest,
};

export class OpenRouterViaAIGateway implements ProviderAdapter {
  readonly name = "openrouter-via-aigateway";

  constructor(
    private readonly env: AppEnv,
    private readonly injectedRun?: AIGatewayRun,
  ) {}

  async chat(req: UpstreamChatRequest, opts: UpstreamDeadlineOptions): Promise<Response> {
    const validation = validateRouterEnv(this.env);
    if (!validation.ok) {
      throw new RouterError("router_config_error", "router environment misconfigured");
    }
    if (!validation.config.openrouterKeyPresent) {
      throw new RouterError("router_config_error", "provider credential is not configured");
    }
    if (this.env.OPENROUTER_API_KEY === undefined) {
      throw new RouterError("router_config_error", "provider credential is not configured");
    }
    return runViaGateway(
      this.env,
      this.injectedRun,
      {
        provider: "openrouter",
        endpoint: "v1/chat/completions",
        providerHeaders: { authorization: `Bearer ${this.env.OPENROUTER_API_KEY}` },
        query: JSON.parse(req.body) as unknown,
        cacheControl: req.cacheControl,
      },
      opts,
    );
  }
}

/** Resolve the provider adapter: injected test seam first, real adapter otherwise. */
export function providerAdapter(env: AppEnv): ProviderAdapter {
  return env.UPSTREAM ?? new OpenRouterViaAIGateway(env);
}

/**
 * Direct Mistral platform lane through Cloudflare AI Gateway (ADR-0039).
 *
 * The gateway's `/mistral` mount exposes the native OpenAI-compatible
 * chat surface, so the translated forward body passes through
 * structurally unchanged (no `provider` object, no reasoning controls —
 * Mistral chat models take neither). The `MISTRAL_API_KEY` Worker
 * secret is injected as a bearer token and never appears in responses
 * or logs. Mistral documents structured outputs on `/v1/chat/
 * completions`, so OpenAI-style `response_format` is forwarded as-is.
 */
import { RouterError } from "../errors";
import { validateRouterEnv } from "../env";
import type { AppEnv } from "../config";
import type {
  ProviderAdapter,
  UpstreamChatRequest,
  UpstreamDeadlineOptions,
} from "./types";
import { runViaGateway, type AIGatewayRun } from "./gateway-run";

export class MistralViaAIGateway implements ProviderAdapter {
  readonly name = "mistral-via-aigateway";

  constructor(
    private readonly env: AppEnv,
    private readonly injectedRun?: AIGatewayRun,
  ) {}

  async chat(req: UpstreamChatRequest, opts: UpstreamDeadlineOptions): Promise<Response> {
    const validation = validateRouterEnv(this.env);
    if (!validation.ok) {
      throw new RouterError("router_config_error", "router environment misconfigured");
    }
    if (!validation.config.mistralKeyPresent || this.env.MISTRAL_API_KEY === undefined) {
      throw new RouterError("router_config_error", "provider credential is not configured");
    }
    return runViaGateway(
      this.env,
      this.injectedRun,
      {
        provider: "mistral",
        endpoint: "chat/completions",
        providerHeaders: { authorization: `Bearer ${this.env.MISTRAL_API_KEY}` },
        query: JSON.parse(req.body) as unknown,
        cacheControl: req.cacheControl,
      },
      opts,
    );
  }
}

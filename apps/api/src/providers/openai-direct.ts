/**
 * Direct OpenAI lane through Cloudflare AI Gateway (ADR-0028).
 *
 * The gateway's `/openai` mount exposes the native OpenAI surface, so
 * the translated forward body passes through structurally unchanged:
 * the only lane-specific shaping (native model id, `reasoning_effort`,
 * no OpenRouter `provider` object) happens in `buildForwardBody`.
 * The `OPENAI_API_KEY` Worker secret is injected as a bearer token and
 * never appears in responses or logs.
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

export class OpenAIViaAIGateway implements ProviderAdapter {
  readonly name = "openai-via-aigateway";

  constructor(
    private readonly env: AppEnv,
    private readonly injectedRun?: AIGatewayRun,
  ) {}

  async chat(req: UpstreamChatRequest, opts: UpstreamDeadlineOptions): Promise<Response> {
    const validation = validateRouterEnv(this.env);
    if (!validation.ok) {
      throw new RouterError("router_config_error", "router environment misconfigured");
    }
    if (!validation.config.openaiKeyPresent || this.env.OPENAI_API_KEY === undefined) {
      throw new RouterError("router_config_error", "provider credential is not configured");
    }
    return runViaGateway(
      this.env,
      this.injectedRun,
      {
        provider: "openai",
        endpoint: "chat/completions",
        providerHeaders: { authorization: `Bearer ${this.env.OPENAI_API_KEY}` },
        query: JSON.parse(req.body) as unknown,
        cacheControl: req.cacheControl,
      },
      opts,
    );
  }
}

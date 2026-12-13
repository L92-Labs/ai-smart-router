/**
 * Direct Anthropic lane through Cloudflare AI Gateway (ADR-0028).
 *
 * The gateway's `/anthropic` mount exposes the native Messages API, so
 * the adapter crosses the deterministic translation boundary in
 * `anthropic-translate.ts`: caller-facing bytes are always OpenAI
 * Chat Completions shape, upstream bytes are always Anthropic shape.
 *
 * The `ANTHROPIC_API_KEY` Worker secret is injected as `x-api-key`
 * (the gateway does not recognize bearer credentials on this mount)
 * and never appears in responses or logs.
 */
import { RouterError } from "../errors";
import { validateRouterEnv } from "../env";
import type { AppEnv } from "../config";
import {
  chatCompletionFromAnthropic,
  MAX_TRANSLATED_BODY_BYTES,
  translateAnthropicSseToChat,
  anthropicChatRequest,
} from "./anthropic-translate";
import type {
  ProviderAdapter,
  UpstreamChatRequest,
  UpstreamDeadlineOptions,
} from "./types";
import { UpstreamCallError } from "./types";
import { runViaGateway, type AIGatewayRun } from "./gateway-run";

export class AnthropicViaAIGateway implements ProviderAdapter {
  readonly name = "anthropic-via-aigateway";

  constructor(
    private readonly env: AppEnv,
    private readonly injectedRun?: AIGatewayRun,
  ) {}

  async chat(req: UpstreamChatRequest, opts: UpstreamDeadlineOptions): Promise<Response> {
    const validation = validateRouterEnv(this.env);
    if (!validation.ok) {
      throw new RouterError("router_config_error", "router environment misconfigured");
    }
    if (!validation.config.anthropicKeyPresent || this.env.ANTHROPIC_API_KEY === undefined) {
      throw new RouterError("router_config_error", "provider credential is not configured");
    }
    const res = await runViaGateway(
      this.env,
      this.injectedRun,
      {
        provider: "anthropic",
        endpoint: "v1/messages",
        providerHeaders: {
          "x-api-key": this.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        query: anthropicChatRequest(JSON.parse(req.body) as Record<string, unknown>, {
          nativeModel: req.upstreamModel,
          maxOutputTokensDefault: req.maxOutputTokensDefault ?? 4_096,
        }),
        cacheControl: req.cacheControl,
      },
      opts,
    );

    if (req.stream) {
      if (res.body === null) return res;
      // Generated fetch body types are unparameterized; the translation
      // stream only re-emits its own UTF-8 encoded chunks.
      const body = res.body as ReadableStream<Uint8Array>;
      return new Response(translateAnthropicSseToChat(body, req.upstreamModel), {
        status: res.status,
        headers: res.headers,
      });
    }

    // Non-streaming: buffer under the existing watchdog budgets, then
    // translate the bounded JSON envelope. Overflow is a retryable
    // upstream failure so the fallback plan may advance.
    if (res.body === null) return res;
    const reader = res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let total = 0;
    let text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_TRANSLATED_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new UpstreamCallError(
            "router_upstream_failure",
            "upstream response exceeds translation limit",
            { retryable: true },
          );
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamCallError(
        "router_upstream_failure",
        "upstream response is not valid JSON",
        { retryable: false },
      );
    }
    const translated = JSON.stringify(chatCompletionFromAnthropic(json, req.upstreamModel));
    return new Response(translated, {
      status: res.status,
      headers: res.headers,
    });
  }
}

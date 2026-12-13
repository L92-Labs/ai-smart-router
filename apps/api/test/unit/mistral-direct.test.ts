import { describe, expect, it } from "vitest";
import { RouterError } from "../../src/errors";
import { MistralViaAIGateway } from "../../src/providers/mistral-direct";
import { makeEnv } from "../helpers";

const opts = { totalTimeoutMs: 5000, firstByteTimeoutMs: 2000, idleTimeoutMs: 1000 };

function completionResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-mistral-1",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

describe("MistralViaAIGateway", () => {
  it("posts through the gateway mistral mount with bearer auth", async () => {
    const { env } = makeEnv({ MISTRAL_API_KEY: "test-only-mistral-key", UPSTREAM: undefined });
    let seenProvider = "";
    let seenEndpoint = "";
    let seenAuth: string | null = null;
    let seenQuery: Record<string, unknown> | null = null;
    const injectedRun = async (request: { provider: string; endpoint: string; headers: Record<string, string>; query: unknown }) => {
      seenProvider = request.provider;
      seenEndpoint = request.endpoint;
      seenAuth = new Headers(request.headers).get("authorization");
      seenQuery = request.query as Record<string, unknown>;
      return completionResponse();
    };
    const adapter = new MistralViaAIGateway(env, injectedRun);
    const body = JSON.stringify({
      model: "mistral-small-2603",
      messages: [{ role: "user", content: "hi" }],
    });
    const res = await adapter.chat(
      { upstreamModel: "mistral-small-2603", body, stream: false, maxOutputTokensDefault: 1024 },
      opts,
    );
    expect(res.status).toBe(200);
    expect(seenProvider).toBe("mistral");
    expect(seenEndpoint).toBe("chat/completions");
    expect(seenAuth).toBe("Bearer test-only-mistral-key");
    const sentQuery = seenQuery as Record<string, unknown> | null;
    expect(sentQuery?.model).toBe("mistral-small-2603");
    await res.body?.cancel();
  });

  it("requires the Mistral platform secret", async () => {
    const { env } = makeEnv({ MISTRAL_API_KEY: undefined, UPSTREAM: undefined });
    const adapter = new MistralViaAIGateway(env, async () => completionResponse());
    await expect(
      adapter.chat(
        { upstreamModel: "mistral-small-2603", body: "{}", stream: false },
        opts,
      ),
    ).rejects.toMatchObject({ code: "router_config_error" } satisfies Partial<RouterError>);
  });

  it("maps retryable upstream statuses so the fallback plan can advance", async () => {
    const { env } = makeEnv({ MISTRAL_API_KEY: "test-only-mistral-key", UPSTREAM: undefined });
    const adapter = new MistralViaAIGateway(
      env,
      async () => new Response("slow down", { status: 429 }),
    );
    await expect(
      adapter.chat({ upstreamModel: "mistral-small-2603", body: "{}", stream: false }, opts),
    ).rejects.toMatchObject({ retryable: true });
    const strict = new MistralViaAIGateway(
      env,
      async () => new Response("bad key", { status: 401 }),
    );
    await expect(
      strict.chat({ upstreamModel: "mistral-small-2603", body: "{}", stream: false }, opts),
    ).rejects.toMatchObject({ retryable: false });
  });

  it("aborts with a retryable timeout when the provider misses the deadline", async () => {
    const { env } = makeEnv({ MISTRAL_API_KEY: "test-only-mistral-key", UPSTREAM: undefined });
    const injectedRun = (_request: unknown, options: { signal: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        options.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    const adapter = new MistralViaAIGateway(env, injectedRun);
    await expect(
      adapter.chat(
        { upstreamModel: "mistral-small-2603", body: "{}", stream: false },
        { totalTimeoutMs: 50, firstByteTimeoutMs: 50, idleTimeoutMs: 50 },
      ),
    ).rejects.toMatchObject({ code: "router_upstream_timeout", retryable: true });
  });
});

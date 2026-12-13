import { describe, expect, it } from "vitest";
import {
  fetchOpenRouterGeneration,
  fetchOpenRouterGenerationEventually,
  parseOpenRouterGeneration,
} from "../../src/providers/openrouter-generation";

describe("OpenRouter generation metadata", () => {
  it("parses billing and latency truth without retaining provider bodies", () => {
    expect(parseOpenRouterGeneration({ data: {
      provider_name: "Parasail",
      finish_reason: "stop",
      native_tokens_prompt: 100,
      native_tokens_completion: 40,
      native_tokens_reasoning: 12,
      native_tokens_cached: 8,
      total_cost: 0.000321,
      latency: 640,
      generation_time: 2100,
      moderation_latency: 20,
      num_fetches: 1,
      router: "openrouter/default",
      upstream_id: "chatcmpl-safe",
      service_tier: "default",
    } })).toEqual({
      providerName: "Parasail",
      finishReason: "stop",
      inputTokens: 100,
      outputTokens: 40,
      reasoningTokens: 12,
      cacheReadTokens: 8,
      actualMicrousd: 321,
      latencyMs: 640,
      generationMs: 2100,
      moderationMs: 20,
      numFetches: 1,
      router: "openrouter/default",
      upstreamId: "chatcmpl-safe",
      serviceTier: "default",
    });
  });

  it("uses a bounded authenticated metadata request", async () => {
    let seenInput: string | URL | Request | null = null;
    let seenAuthorization: string | null = null;
    const fetcher: typeof fetch = (input, init) => {
      seenInput = input;
      seenAuthorization = new Headers(init?.headers).get("authorization");
      return Promise.resolve(Response.json({ data: { latency: 12 } }));
    };
    const result = await fetchOpenRouterGeneration("test-key", "gen-safe", fetcher);
    expect(result?.latencyMs).toBe(12);
    expect(seenInput).toBe("https://openrouter.ai/api/v1/generation?id=gen-safe");
    expect(seenAuthorization).toBe("Bearer test-key");
  });

  it("retries transient eventual-consistency misses with bounded backoff", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetcher: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(calls < 3
        ? new Response(null, { status: 404 })
        : Response.json({ data: { latency: 44 } }));
    };
    const result = await fetchOpenRouterGenerationEventually("test-key", "gen-late", {
      fetcher,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
      retryDelaysMs: [0, 1_000, 2_000, 4_000],
    });
    expect(result?.latencyMs).toBe(44);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it("does not retry permanent authentication failures", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await fetchOpenRouterGenerationEventually("bad-key", "gen-safe", {
      fetcher: () => { calls += 1; return Promise.resolve(new Response(null, { status: 401 })); },
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    expect(result).toBeNull();
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });
});

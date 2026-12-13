import { describe, expect, it } from "vitest";
import { RouterError } from "../../src/errors";
import {
  ZAI_CODING_PLAN_BASE_URL,
  ZaiCodingPlanAdapter,
} from "../../src/providers/zai-direct";
import { makeEnv } from "../helpers";

const opts = { totalTimeoutMs: 5000, firstByteTimeoutMs: 2000, idleTimeoutMs: 1000 };

function completionResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-zai-1",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

describe("ZaiCodingPlanAdapter", () => {
  it("posts the forward body to the coding-plan surface with bearer auth", async () => {
    const { env } = makeEnv({ ZAI_CODING_PLAN_API_KEY: "test-only-zai-key", UPSTREAM: undefined });
    let seenUrl = "";
    let seenAuth: string | null = null;
    let seenBody: Record<string, unknown> | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      seenUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenAuth = new Headers(init?.headers).get("authorization");
      seenBody = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
      return completionResponse();
    };
    const adapter = new ZaiCodingPlanAdapter(env, fetchImpl);
    const body = JSON.stringify({
      model: "glm-5.3",
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    const res = await adapter.chat(
      { upstreamModel: "glm-5.3", body, stream: false, maxOutputTokensDefault: 1024 },
      opts,
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe(`${ZAI_CODING_PLAN_BASE_URL}/chat/completions`);
    expect(seenAuth).toBe("Bearer test-only-zai-key");
    const sentBody = seenBody as Record<string, unknown> | null;
    expect(sentBody?.model).toBe("glm-5.3");
    expect(sentBody?.reasoning_effort).toBe("max");
    await res.body?.cancel();
  });

  it("requires the coding-plan secret", async () => {
    const { env } = makeEnv({ ZAI_CODING_PLAN_API_KEY: undefined, UPSTREAM: undefined });
    const adapter = new ZaiCodingPlanAdapter(env, async () => completionResponse());
    await expect(
      adapter.chat(
        { upstreamModel: "glm-5.3", body: "{}", stream: false },
        opts,
      ),
    ).rejects.toMatchObject({ code: "router_config_error" } satisfies Partial<RouterError>);
  });

  it("maps retryable upstream statuses so the fallback plan can advance", async () => {
    const { env } = makeEnv({ ZAI_CODING_PLAN_API_KEY: "test-only-zai-key", UPSTREAM: undefined });
    const adapter = new ZaiCodingPlanAdapter(env, async () => new Response("slow down", { status: 429 }));
    await expect(
      adapter.chat({ upstreamModel: "glm-5.3", body: "{}", stream: false }, opts),
    ).rejects.toMatchObject({ retryable: true });
    const strict = new ZaiCodingPlanAdapter(
      env,
      async () => new Response("not on this plan", { status: 403 }),
    );
    await expect(
      strict.chat({ upstreamModel: "glm-5.3", body: "{}", stream: false }, opts),
    ).rejects.toMatchObject({ retryable: false });
  });

  it("aborts with a retryable timeout when the provider misses the deadline", async () => {
    const { env } = makeEnv({ ZAI_CODING_PLAN_API_KEY: "test-only-zai-key", UPSTREAM: undefined });
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    const adapter = new ZaiCodingPlanAdapter(env, fetchImpl);
    await expect(
      adapter.chat(
        { upstreamModel: "glm-5.3", body: "{}", stream: false },
        { totalTimeoutMs: 50, firstByteTimeoutMs: 50, idleTimeoutMs: 50 },
      ),
    ).rejects.toMatchObject({ code: "router_upstream_timeout", retryable: true });
  });
});

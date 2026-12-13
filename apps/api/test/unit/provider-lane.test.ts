import { describe, expect, it } from "vitest";
import { staticCatalog } from "../../src/catalog/catalog";
import { buildForwardBody } from "../../src/routing/forward";
import {
  laneUpstreamModel,
  providerAdapterForLane,
  selectProviderLane,
} from "../../src/providers/lane";
import { DEFAULT_PROVIDER_ROUTING_CONFIG } from "../../src/provider-routing/types";
import { makeEnv } from "../helpers";

const anthropicEntry = staticCatalog.byAlias("claude-opus-5.5")!;
const openaiEntry = staticCatalog.byAlias("gpt-6.2-sol-high")!;
const glmEntry = staticCatalog.byAlias("glm-5.3")!;
const glmFlashEntry = staticCatalog.byAlias("glm-5.3-flash")!;
const mistralEntry = staticCatalog.byAlias("mistral-small-4")!;

function laneInput(entry = anthropicEntry, overrides = {}) {
  return {
    entry,
    openaiKeyPresent: false,
    anthropicKeyPresent: false,
    zaiKeyPresent: false,
    mistralKeyPresent: false,
    directLanesEnabled: true,
    structuredOutput: false,
    privacyRestricted: false,
    ...overrides,
  };
}

describe("selectProviderLane", () => {
  it("stays on OpenRouter without provider secrets", () => {
    expect(selectProviderLane(laneInput())).toBe("openrouter");
  });

  it("picks the direct Anthropic lane only with key and native id", () => {
    expect(
      selectProviderLane(laneInput(anthropicEntry, { anthropicKeyPresent: true })),
    ).toBe("anthropic");
    expect(
      selectProviderLane(laneInput(glmEntry, { anthropicKeyPresent: true, openaiKeyPresent: true })),
    ).toBe("openrouter");
  });

  it("picks the direct OpenAI lane for OpenAI-family aliases", () => {
    expect(selectProviderLane(laneInput(openaiEntry, { openaiKeyPresent: true }))).toBe("openai");
  });

  it("prefers OpenAI direct even with tools (ADR-0043); fail-safe twin rescues 400s", () => {
    expect(
      selectProviderLane(laneInput(openaiEntry, { openaiKeyPresent: true, toolSurface: true })),
    ).toBe("openai");
    expect(
      selectProviderLane(laneInput(openaiEntry, { openaiKeyPresent: true, toolSurface: false })),
    ).toBe("openai");
  });

  it("leads GLM aliases on the Z.AI coding plan when its key exists", () => {
    expect(selectProviderLane(laneInput(glmEntry, { zaiKeyPresent: true }))).toBe("zai");
    expect(selectProviderLane(laneInput(glmFlashEntry, { zaiKeyPresent: true }))).toBe("zai");
    // GLM entries have no openai/anthropic native ids.
    expect(selectProviderLane(laneInput(glmEntry, { openaiKeyPresent: true, anthropicKeyPresent: true }))).toBe("openrouter");
  });

  it("keeps structured-output and privacy-restricted requests off the Z.AI lane", () => {
    expect(
      selectProviderLane(laneInput(glmEntry, { zaiKeyPresent: true, structuredOutput: true })),
    ).toBe("openrouter");
    expect(
      selectProviderLane(laneInput(glmEntry, { zaiKeyPresent: true, privacyRestricted: true })),
    ).toBe("openrouter");
  });

  it("picks the Mistral lane only with key and native id", () => {
    expect(selectProviderLane(laneInput(mistralEntry, { mistralKeyPresent: true }))).toBe("mistral");
    expect(selectProviderLane(laneInput(mistralEntry))).toBe("openrouter");
  });

  it("lets structured-output requests onto the Mistral lane", () => {
    expect(
      selectProviderLane(laneInput(mistralEntry, { mistralKeyPresent: true, structuredOutput: true })),
    ).toBe("mistral");
  });

  it("uses the Mistral-hosted GLM fallback when the plan lane key is absent", () => {
    expect(selectProviderLane(laneInput(glmEntry, { mistralKeyPresent: true }))).toBe("mistral");
    // Z.AI still leads: the plan lane outranks the Mistral-hosted route.
    expect(
      selectProviderLane(laneInput(glmEntry, { zaiKeyPresent: true, mistralKeyPresent: true })),
    ).toBe("zai");
  });

  it("trails Mistral behind the zai/openai direct lanes for GLM", () => {
    // GLM has no anthropic native id; openai/zai unsupported here, so
    // with only those keys present it must NOT land on mistral unless
    // the mistral key exists too.
    expect(
      selectProviderLane(
        laneInput(glmEntry, { openaiKeyPresent: true, anthropicKeyPresent: true, mistralKeyPresent: true }),
      ),
    ).toBe("mistral");
  });

  it("keeps structured-output requests off the Anthropic lane", () => {
    expect(
      selectProviderLane(
        laneInput(anthropicEntry, {
          anthropicKeyPresent: true,
          structuredOutput: true,
        }),
      ),
    ).toBe("openrouter");
  });

  it("honors the ROUTER_DIRECT_LANES kill switch", () => {
    expect(
      selectProviderLane(
        laneInput(anthropicEntry, { anthropicKeyPresent: true, directLanesEnabled: false }),
      ),
    ).toBe("openrouter");
  });

  it("walks a routing profile's provider pool in its own order", () => {
    // GLM aliases skip the unsupported openai lane and land on zai.
    expect(
      selectProviderLane(laneInput(glmEntry, {
        openaiKeyPresent: true, zaiKeyPresent: true,
        providerPool: ["openai", "zai", "anthropic"],
      })),
    ).toBe("zai");
    // An explicit openrouter entry in the pool is honored immediately.
    expect(
      selectProviderLane(laneInput(glmEntry, {
        anthropicKeyPresent: true, zaiKeyPresent: true,
        providerPool: ["openrouter", "zai"],
      })),
    ).toBe("openrouter");
    // No supported lane in the pool degrades to the openrouter tail.
    expect(
      selectProviderLane(laneInput(anthropicEntry, { providerPool: ["zai", "openai"] })),
    ).toBe("openrouter");
    // Structured-output still skips zai inside a profile.
    expect(
      selectProviderLane(laneInput(glmEntry, {
        zaiKeyPresent: true, structuredOutput: true,
        providerPool: ["zai"],
      })),
    ).toBe("openrouter");
    // A profile naming only mistral serves structured output there.
    expect(
      selectProviderLane(laneInput(mistralEntry, {
        mistralKeyPresent: true, structuredOutput: true,
        providerPool: ["mistral"],
      })),
    ).toBe("mistral");
  });
});

describe("laneUpstreamModel", () => {
  it("maps catalog entries to vendor-native ids", () => {
    expect(laneUpstreamModel(anthropicEntry.provider, "openrouter")).toBe(
      "anthropic/claude-opus-5.5",
    );
    expect(laneUpstreamModel(anthropicEntry.provider, "anthropic")).toBe("claude-opus-5-5");
    expect(laneUpstreamModel(openaiEntry.provider, "openai")).toBe("gpt-6.2-sol");
    expect(laneUpstreamModel(glmEntry.provider, "zai")).toBe("glm-5.3");
    expect(laneUpstreamModel(glmEntry.provider, "mistral")).toBe("zai-glm-5-3");
    expect(laneUpstreamModel(mistralEntry.provider, "mistral")).toBe("mistral-small-2603");
    expect(laneUpstreamModel(mistralEntry.provider, "zai")).toBeUndefined();
    expect(laneUpstreamModel(glmEntry.provider, "anthropic")).toBeUndefined();
    expect(laneUpstreamModel(glmEntry.provider, "openai")).toBeUndefined();
    expect(laneUpstreamModel(anthropicEntry.provider, "zai")).toBeUndefined();
  });
});

describe("providerAdapterForLane", () => {
  it("the UPSTREAM test seam overrides every lane", () => {
    const { env, upstream } = makeEnv();
    expect(providerAdapterForLane(env, "openai")).toBe(upstream);
    expect(providerAdapterForLane(env, "anthropic")).toBe(upstream);
    expect(providerAdapterForLane(env, "openrouter")).toBe(upstream);
  });
});

describe("buildForwardBody lane shaping", () => {
  const request = {
    model: "auto",
    messages: [{ role: "user", content: "hi" }],
  } as Parameters<typeof buildForwardBody>[0];

  it("keeps strict-tool requests off the Anthropic lane", () => {
    // Messages has no strict-schema surface; serving there would drop
    // the caller's constraint. With the key present and no strict
    // tools, anthropic wins; with strict tools it must not.
    const base = laneInput(anthropicEntry, { anthropicKeyPresent: true });
    expect(selectProviderLane(base)).toBe("anthropic");
    expect(selectProviderLane({ ...base, strictTools: true })).toBe("openrouter");
  });

  it("keeps OpenRouter provider preferences and the reasoning preset", () => {
    const body = buildForwardBody(
      request,
      openaiEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openrouter",
    );
    expect(body.model).toBe("openai/gpt-6.2-sol");
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.provider).toBeDefined();
  });

  it("translates the reasoning preset to reasoning_effort on the OpenAI lane", () => {
    const body = buildForwardBody(
      request,
      openaiEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openai",
    );
    expect(body.model).toBe("gpt-6.2-sol");
    expect(body.reasoning_effort).toBe("high");
    expect(body.reasoning).toBeUndefined();
    expect(body.provider).toBeUndefined();
  });

  it("forwards stream_options only on streaming OpenAI-compatible lanes", () => {
    const streaming = {
      ...request,
      stream: true,
      stream_options: { include_usage: true },
    };
    const openrouter = buildForwardBody(
      streaming,
      glmEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openrouter",
    );
    expect(openrouter.stream_options).toEqual({ include_usage: true });
    // The Anthropic lane rejects unknown fields; its SSE translation
    // synthesizes the usage chunk itself.
    const anthropic = buildForwardBody(
      streaming,
      anthropicEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "anthropic",
    );
    expect(anthropic.stream_options).toBeUndefined();
    // Non-streaming calls never carry it.
    const nonStreaming = buildForwardBody(
      { ...streaming, stream: false },
      glmEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openai",
    );
    expect(nonStreaming.stream_options).toBeUndefined();
  });

  it("strips echoed reasoning_content from assistant history", () => {
    const withEcho = {
      ...request,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          reasoning_content: "thinking about the tool call",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "write", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    } as Parameters<typeof buildForwardBody>[0];
    const body = buildForwardBody(
      withEcho,
      glmEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openrouter",
    );
    const messages = body.messages as Array<{ role: string; reasoning_content?: unknown }>;
    expect(messages[1].role).toBe("assistant");
    expect(messages[1].reasoning_content).toBeUndefined();
  });

  it("strips OpenAI/OpenRouter assistant echo residue before forwarding (ADR-0044)", () => {
    const withEcho = {
      ...request,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          refusal: null,
          reasoning: null,
          reasoning_details: [{ type: "reasoning.encrypted", data: "blob" }],
          annotations: [],
          tool_calls: [
            {
              index: 0,
              id: "c1",
              type: "function",
              function: { name: "write", arguments: "{}" },
            },
          ],
        },
      ],
    } as Parameters<typeof buildForwardBody>[0];
    const body = buildForwardBody(
      withEcho,
      openaiEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openrouter",
    );
    const messages = body.messages as Array<{
      role: string;
      refusal?: unknown;
      reasoning?: unknown;
      reasoning_details?: unknown;
      annotations?: unknown;
      tool_calls?: Array<{ index?: unknown; id: string }>;
    }>;
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "write", arguments: "{}" } }],
    });
    expect(messages[1].refusal).toBeUndefined();
    expect(messages[1].reasoning).toBeUndefined();
    expect(messages[1].reasoning_details).toBeUndefined();
    expect(messages[1].annotations).toBeUndefined();
    expect(messages[1].tool_calls?.[0].index).toBeUndefined();
  });

  it("translates max_tokens to max_completion_tokens on the OpenAI lane", () => {
    const withMaxTokens = buildForwardBody(
      { ...request, max_tokens: 16 },
      openaiEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openai",
    );
    expect(withMaxTokens.max_tokens).toBeUndefined();
    expect(withMaxTokens.max_completion_tokens).toBe(16);
    const withNative = buildForwardBody(
      { ...request, max_tokens: 16, max_completion_tokens: 64 },
      openaiEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openai",
    );
    expect(withNative.max_tokens).toBeUndefined();
    expect(withNative.max_completion_tokens).toBe(64);
    // Other lanes keep the caller's parameter untouched.
    const openrouter = buildForwardBody(
      { ...request, max_tokens: 16 },
      openaiEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "openrouter",
    );
    expect(openrouter.max_tokens).toBe(16);
    expect(openrouter.max_completion_tokens).toBeUndefined();
  });

  it("emits a provider-neutral body on the Anthropic lane", () => {
    const body = buildForwardBody(
      request,
      anthropicEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "anthropic",
    );
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.provider).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
  });

  it("pins the catalog reasoning effort on the Z.AI coding-plan lane", () => {
    const body = buildForwardBody(
      request,
      glmEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "zai",
    );
    expect(body.model).toBe("glm-5.3");
    expect(body.thinking).toEqual({ type: "enabled" });
    expect(body.reasoning_effort).toBe("max");
    expect(body.provider).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
    const flash = buildForwardBody(
      request,
      glmFlashEntry.provider,
      DEFAULT_PROVIDER_ROUTING_CONFIG,
      "zai",
    );
    expect(flash.model).toBe("glm-5.3-flash");
    expect(flash.reasoning_effort).toBe("max");
  });
});

import { describe, expect, it } from "vitest";
import {
  parseMistralBudget,
  parseZaiQuota,
  providerCreditsStatus,
} from "../../src/admin/credits";
import { makeEnv } from "../helpers";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Route by path so concurrent provider calls resolve independently. */
function fetcherFor(
  routes: Record<string, () => Response>,
): typeof fetch {
  return (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    for (const [path, respond] of Object.entries(routes)) {
      if (url.includes(path)) return Promise.resolve(respond());
    }
    return Promise.resolve(jsonResponse({ error: "not found" }, 404));
  };
}

const CREDITS_BODY = { data: { total_credits: 25, total_usage: 12.3456 } };
const KEY_BODY = { data: { label: "router", limit: 20, usage: 11.5 } };
const MISTRAL_BUDGET = {
  currency: "EUR",
  api_budget: {
    usage_percentage: 42.5,
    initial_budget: 100,
    remaining_budget: 57.5,
    reset_at: "2026-12-01T00:00:00Z",
  },
  vibe_budget: { usage_percentage: 10, remaining_budget: 90 },
  payg_enabled: false,
};
const ZAI_QUOTA = {
  code: 200,
  success: true,
  data: {
    limits: [
      {
        type: "TOKENS_LIMIT",
        unit: 3,
        number: 5,
        usage: 800_000_000,
        currentValue: 100_000_000,
        remaining: 700_000_000,
        percentage: 12.5,
        nextResetTime: 1_795_400_000_000,
      },
      {
        type: "TOKENS_LIMIT",
        unit: 6,
        number: 1,
        usage: 2_000_000_000,
        currentValue: 2_000_000_000,
        remaining: 0,
        percentage: 100,
        nextResetTime: 1_795_500_000_000,
      },
    ],
  },
};

describe("providerCreditsStatus", () => {
  it("reports credential presence only, and no wallet without the OpenRouter key", async () => {
    const { env } = makeEnv({
      OPENROUTER_API_KEY: undefined,
      OPENAI_API_KEY: "test-openai",
      ANTHROPIC_API_KEY: "test-anthropic",
      MISTRAL_API_KEY: undefined,
      ZAI_CODING_PLAN_API_KEY: undefined,
    });
    const status = await providerCreditsStatus(env, undefined, fetcherFor({}));
    expect(status.openrouter).toBeNull();
    expect(status.openrouterUnavailableReason).toBe("not_configured");
    expect(status.mistralUnavailableReason).toBe("not_configured");
    expect(status.zaiUnavailableReason).toBe("not_configured");
    expect(status.providers).toEqual({
      openrouter: false,
      openai: true,
      anthropic: true,
      zai: false,
      mistral: false,
    });
    expect(JSON.stringify(status)).not.toContain("test-openai");
    expect(JSON.stringify(status)).not.toContain("test-anthropic");
  });

  it("merges wallet and key data, bounding every number", async () => {
    const { env } = makeEnv();
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const status = await providerCreditsStatus(
      env,
      undefined,
      fetcherFor({
        credits: () => jsonResponse(CREDITS_BODY),
        key: () => jsonResponse(KEY_BODY),
      }),
    );
    expect(status.openrouter).toEqual({
      totalCreditsUsd: 25,
      totalUsageUsd: 12.3456,
      remainingUsd: 12.6544,
      keyLimitUsd: 20,
      keyUsageUsd: 11.5,
      keyRemainingUsd: 8.5,
      keyLabel: "router",
    });
    expect(status.openrouterUnavailableReason).toBeNull();
    expect(status.cacheHit).toBe(false);
  });

  it("handles an unlimited key (null limit) without inventing numbers", async () => {
    const { env } = makeEnv();
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const status = await providerCreditsStatus(
      env,
      undefined,
      fetcherFor({
        credits: () => jsonResponse(CREDITS_BODY),
        key: () => jsonResponse({ data: { label: "router", limit: null, usage: 3 } }),
      }),
    );
    expect(status.openrouter?.keyLimitUsd).toBeNull();
    expect(status.openrouter?.keyRemainingUsd).toBeNull();
    expect(status.openrouter?.keyUsageUsd).toBe(3);
    expect(status.openrouter?.remainingUsd).toBe(12.6544);
  });

  it("degrades to a stale KV snapshot when the live call fails", async () => {
    let puts = 0;
    const { env } = makeEnv({ MISTRAL_API_KEY: undefined, ZAI_CODING_PLAN_API_KEY: undefined });
    env.CACHE = {
      get: async () => null,
      put: async () => {
        puts += 1;
      },
    } as unknown as KVNamespace;
    const first = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => jsonResponse(CREDITS_BODY),
      key: () => jsonResponse(KEY_BODY),
    }));
    expect(first.cacheHit).toBe(false);
    expect(puts).toBe(1);

    const snapshot = {
      ...first,
      fetchedAtMs: 1_000,
      cacheHit: false,
    };
    const { env: env2 } = makeEnv({ MISTRAL_API_KEY: undefined, ZAI_CODING_PLAN_API_KEY: undefined });
    env2.CACHE = {
      get: async () => snapshot,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const second = await providerCreditsStatus(env2, undefined, fetcherFor({
      credits: () => new Response("upstream down", { status: 502 }),
    }));
    expect(second.cacheHit).toBe(true);
    expect(second.fetchedAtMs).toBe(1_000);
    expect(second.openrouter?.totalCreditsUsd).toBe(25);
    expect(second.openrouterUnavailableReason).toBeNull();
  });

  it("reports unavailable (not an error) on provider failure with no snapshot", async () => {
    const { env } = makeEnv({ MISTRAL_API_KEY: undefined, ZAI_CODING_PLAN_API_KEY: undefined });
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const status = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => new Response("nope", { status: 500 }),
    }));
    expect(status.openrouter).toBeNull();
    expect(status.openrouterUnavailableReason).toBe("unavailable");
  });

  it("treats malformed provider numbers as unavailable instead of trusting them", async () => {
    const { env } = makeEnv({ MISTRAL_API_KEY: undefined, ZAI_CODING_PLAN_API_KEY: undefined });
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const status = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => jsonResponse({ data: { total_credits: "lots", total_usage: -5 } }),
      key: () => jsonResponse(KEY_BODY),
    }));
    expect(status.openrouter).toBeNull();
    expect(status.openrouterUnavailableReason).toBe("unavailable");
  });

  it("sums OpenAI org costs when the key can read them", async () => {
    const { env } = makeEnv({
      OPENAI_API_KEY: "test-only-openai-costs-key",
      MISTRAL_API_KEY: undefined,
      ZAI_CODING_PLAN_API_KEY: undefined,
    });
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const costsBody = {
      data: [
        { amount: { value: 1.25, currency: "usd" } },
        { amount: { value: 2.5, currency: "usd" } },
        { amount: { value: "junk" } },
      ],
    };
    const status = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => jsonResponse(CREDITS_BODY),
      key: () => jsonResponse(KEY_BODY),
      "organization/costs": () => jsonResponse(costsBody),
    }));
    expect(status.openaiUsage).toEqual({ windowDays: 30, totalUsageUsd: 3.75, source: "admin_key" });
    expect(status.openaiUnavailableReason).toBeNull();
  });

  it("maps a non-admin OpenAI key to requires_admin_key", async () => {
    const { env } = makeEnv({
      OPENAI_API_KEY: "test-only-openai-costs-key",
      MISTRAL_API_KEY: undefined,
      ZAI_CODING_PLAN_API_KEY: undefined,
    });
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const status = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => jsonResponse(CREDITS_BODY),
      key: () => jsonResponse(KEY_BODY),
      "organization/costs": () => new Response("insufficient_quotas", { status: 403 }),
    }));
    expect(status.openaiUsage).toBeNull();
    expect(status.openaiUnavailableReason).toBe("requires_admin_key");
  });

  it("parses Mistral budget and marks exhausted at 100%", async () => {
    const { env } = makeEnv({
      MISTRAL_API_KEY: "test-mistral",
      ZAI_CODING_PLAN_API_KEY: undefined,
    });
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const status = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => jsonResponse(CREDITS_BODY),
      key: () => jsonResponse(KEY_BODY),
      "billing/budget": () => jsonResponse(MISTRAL_BUDGET),
    }));
    expect(status.mistralBudget?.currency).toBe("EUR");
    expect(status.mistralBudget?.api.usedPct).toBe(42.5);
    expect(status.mistralBudget?.api.remaining).toBe(57.5);
    expect(status.mistralBudget?.vibe?.usedPct).toBe(10);
    expect(status.mistralUnavailableReason).toBeNull();
    expect(JSON.stringify(status)).not.toContain("test-mistral");

    const exhausted = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => jsonResponse(CREDITS_BODY),
      key: () => jsonResponse(KEY_BODY),
      "billing/budget": () =>
        jsonResponse({
          ...MISTRAL_BUDGET,
          api_budget: { ...MISTRAL_BUDGET.api_budget, usage_percentage: 100, remaining_budget: 0 },
        }),
    }));
    expect(exhausted.mistralUnavailableReason).toBe("exhausted");
  });

  it("parses Z.AI quota windows and marks weekly exhaustion", async () => {
    const { env } = makeEnv({
      ZAI_CODING_PLAN_API_KEY: "test-zai",
      MISTRAL_API_KEY: undefined,
    });
    env.CACHE = {
      get: async () => null,
      put: async () => undefined,
    } as unknown as KVNamespace;
    const status = await providerCreditsStatus(env, undefined, fetcherFor({
      credits: () => jsonResponse(CREDITS_BODY),
      key: () => jsonResponse(KEY_BODY),
      "usage/quota/limit": () => jsonResponse(ZAI_QUOTA),
    }));
    expect(status.zaiQuota?.windows).toHaveLength(2);
    expect(status.zaiQuota?.windows.map((w) => w.kind)).toEqual(["session_5h", "weekly"]);
    expect(status.zaiUnavailableReason).toBe("exhausted");
    expect(JSON.stringify(status)).not.toContain("test-zai");
  });
});

describe("parseMistralBudget / parseZaiQuota", () => {
  it("rejects empty Mistral bodies", () => {
    expect(parseMistralBudget({})).toBeNull();
    expect(parseMistralBudget({ currency: "EUR" })).toBeNull();
  });

  it("rejects Z.AI bodies without token windows", () => {
    expect(parseZaiQuota({ data: { limits: [{ type: "TIME_LIMIT", unit: 5, number: 1 }] } })).toBeNull();
  });
});

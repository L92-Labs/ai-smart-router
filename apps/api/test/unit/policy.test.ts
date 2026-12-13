import { describe, expect, it } from "vitest";
import { BASELINE_ALIAS, buildCatalog, staticCatalog } from "../../src/catalog/catalog";
import { RouterError } from "../../src/errors";
import { resolveRoute, STATIC_POLICY_VERSION } from "../../src/policy/static";

const fullAllowlist = new Set(staticCatalog.enabledEntries().map((entry) => entry.alias));

describe("static policy resolution", () => {
  it("maps every auto alias to the project default (Stage 1 static behavior)", () => {
    for (const model of ["auto:intelligence", "auto:balance", "auto:cost"]) {
      const route = resolveRoute({
        requestedModel: model,
        killSwitch: false,
        allowlist: fullAllowlist,
        projectDefaultAlias: BASELINE_ALIAS,
        catalog: staticCatalog,
      });
      expect(route.alias).toBe("glm-5.3");
      expect(route.reason).toBe("stage1_auto_alias_static");
      expect(route.policyVersion).toBe(STATIC_POLICY_VERSION);
      expect(route.entry.provider.upstreamModel).toBe("z-ai/glm-5.3");
    }
  });

  it("resolves static:baseline explicitly", () => {
    const route = resolveRoute({
      requestedModel: "static:baseline",
      killSwitch: false,
      allowlist: fullAllowlist,
      projectDefaultAlias: BASELINE_ALIAS,
      catalog: staticCatalog,
    });
    expect(route.alias).toBe("glm-5.3");
    expect(route.reason).toBe("static_baseline");
  });

  it("kill switch forces auto aliases to the catalog baseline over the project default", () => {
    const route = resolveRoute({
      requestedModel: "auto:cost",
      killSwitch: true,
      allowlist: fullAllowlist,
      projectDefaultAlias: "glm-5.3-flash",
      catalog: staticCatalog,
    });
    expect(route.alias).toBe("glm-5.3");
    expect(route.reason).toBe("kill_switch_static");
  });

  it("kill switch falls back to the project default when the baseline is not allowlisted", () => {
    const route = resolveRoute({
      requestedModel: "auto:balance",
      killSwitch: true,
      allowlist: new Set(["glm-5.3-flash"]),
      projectDefaultAlias: "glm-5.3-flash",
      catalog: staticCatalog,
    });
    expect(route.alias).toBe("glm-5.3-flash");
    expect(route.reason).toBe("kill_switch_static");
  });

  it("fails closed when no allowlisted static route exists", () => {
    expect(() =>
      resolveRoute({
        requestedModel: "auto:balance",
        killSwitch: true,
        allowlist: new Set(["gpt-99"]),
        projectDefaultAlias: "gpt-99",
        catalog: staticCatalog,
      }),
    ).toThrowRouterError("router_policy_denied");
  });

  it("resolves allowlisted concrete aliases", () => {
    const route = resolveRoute({
      requestedModel: "glm-5.3-flash",
      killSwitch: false,
      allowlist: fullAllowlist,
      projectDefaultAlias: BASELINE_ALIAS,
      catalog: staticCatalog,
    });
    expect(route.alias).toBe("glm-5.3-flash");
    expect(route.reason).toBe("explicit_model");
  });

  it("rejects unknown selectors and non-allowlisted aliases", () => {
    expect(() =>
      resolveRoute({
        requestedModel: "gpt-99",
        killSwitch: false,
        allowlist: fullAllowlist,
        projectDefaultAlias: BASELINE_ALIAS,
        catalog: staticCatalog,
      }),
    ).toThrowRouterError("router_model_unknown");
    expect(() =>
      resolveRoute({
        requestedModel: "auto:fastest",
        killSwitch: false,
        allowlist: fullAllowlist,
        projectDefaultAlias: BASELINE_ALIAS,
        catalog: staticCatalog,
      }),
    ).toThrowRouterError("router_model_unknown");
    expect(() =>
      resolveRoute({
        requestedModel: "claude-fable-5",
        killSwitch: false,
        allowlist: new Set(["glm-5.3"]),
        projectDefaultAlias: BASELINE_ALIAS,
        catalog: staticCatalog,
      }),
    ).toThrowRouterError("router_policy_denied");
  });
});

describe("catalog construction", () => {
  const entry = staticCatalog.entries[0];

  it("rejects duplicate aliases and missing baselines", () => {
    expect(() => buildCatalog([entry, entry], entry.alias, "v", 0)).toThrow(/duplicate/);
    expect(() => buildCatalog([entry], "missing", "v", 0)).toThrow(/baseline/);
  });

  it("exposes only enabled entries and stable lookup", () => {
    expect(staticCatalog.enabledEntries().length).toBe(staticCatalog.entries.length);
    expect(staticCatalog.byAlias("glm-5.3")?.displayName).toBe("GLM-5.3");
    expect(staticCatalog.byAlias("nope")).toBeUndefined();
  });

  it("pins catalog-8 routes, limits, presets, and standard non-promotional prices", () => {
    expect(staticCatalog.version).toBe("catalog-8");
    expect(staticCatalog.byAlias("glm-5.3")).toMatchObject({
      capabilities: { contextWindow: 1_048_576, maxOutputTokens: 131_072 },
      cost: { inputUsdPerMtok: 1.4, outputUsdPerMtok: 4.4 },
    });
    expect(staticCatalog.byAlias("glm-5.3-flash")).toMatchObject({
      capabilities: { contextWindow: 1_310_720, maxOutputTokens: 131_072 },
      cost: { inputUsdPerMtok: 0.15, outputUsdPerMtok: 0.5 },
    });
    // ADR-0039: Mistral-native ids on the mistral lane, OpenRouter fail-safe.
    expect(staticCatalog.byAlias("mistral-large-4")).toMatchObject({
      provider: {
        upstreamModel: "mistralai/mistral-large-4-0",
        lanes: { mistral: "mistral-large-4" },
      },
      capabilities: { contextWindow: 1_048_576, maxOutputTokens: 16_384 },
      cost: { inputUsdPerMtok: 0.7, outputUsdPerMtok: 2.1 },
    });
    expect(staticCatalog.byAlias("mistral-small-4")).toMatchObject({
      provider: { lanes: { mistral: "mistral-small-2603" } },
      cost: { inputUsdPerMtok: 0.15, outputUsdPerMtok: 0.6 },
    });
    expect(staticCatalog.byAlias("codestral-25.08")).toMatchObject({
      provider: { lanes: { mistral: "codestral-2508" } },
      cost: { inputUsdPerMtok: 0.3, outputUsdPerMtok: 0.9 },
    });
    expect(staticCatalog.byAlias("ministral-3-3b")).toMatchObject({
      provider: { lanes: { mistral: "ministral-3-3b-2512" } },
      cost: { inputUsdPerMtok: 0.1, outputUsdPerMtok: 0.1 },
    });
    expect(staticCatalog.byAlias("glm-5.3")?.provider.lanes?.mistral).toBe("zai-glm-5-3");
    expect(staticCatalog.byAlias("claude-fable-5")).toMatchObject({
      provider: { upstreamModel: "anthropic/claude-fable-5" },
      capabilities: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
      cost: { inputUsdPerMtok: 10, outputUsdPerMtok: 50 },
    });
    expect(staticCatalog.byAlias("gpt-6.2-sol-medium")).toMatchObject({
      provider: {
        upstreamModel: "openai/gpt-6.2-sol",
        requestPreset: { reasoning: { effort: "medium" } },
      },
      cost: { inputUsdPerMtok: 2, outputUsdPerMtok: 10, inputTokenOverhead: 0 },
    });
    expect(staticCatalog.byAlias("gpt-6.2-sol-high")?.provider.requestPreset).toEqual({
      reasoning: { effort: "high" },
    });
    expect(staticCatalog.byAlias("gpt-6.2-sol-max")?.provider.requestPreset).toEqual({
      reasoning: { effort: "max" },
    });
    expect(staticCatalog.byAlias("gpt-6.2-sol-ultra")).toMatchObject({
      provider: {
        upstreamModel: "openai/gpt-6.2-sol-pro",
        requestPreset: { reasoning: { effort: "max" } },
      },
      cost: { inputUsdPerMtok: 2, outputUsdPerMtok: 10, inputTokenOverhead: 1_504 },
    });
    expect(staticCatalog.byAlias("gpt-6.2-astra")).toMatchObject({
      provider: { upstreamModel: "openai/gpt-6.2-astra", lanes: { openai: "gpt-6.2-astra" } },
      cost: { inputUsdPerMtok: 8, outputUsdPerMtok: 40 },
    });
    expect(staticCatalog.byAlias("gpt-6.1-sol-medium")).toBeUndefined();
    expect(staticCatalog.byAlias("gpt-6-astra")).toBeUndefined();
    expect(staticCatalog.byAlias("claude-sonnet-4.5")).toBeUndefined();
  });
});

declare module "vitest" {
  interface Assertion {
    toThrowRouterError(code: string): void;
  }
}

expect.extend({
  toThrowRouterError(received: () => unknown, code: string) {
    try {
      received();
      return { pass: false, message: () => `expected function to throw RouterError ${code}` };
    } catch (err) {
      const ok = err instanceof RouterError && err.code === code;
      return {
        pass: ok,
        message: () =>
          ok
            ? ""
            : `expected RouterError ${code}, got ${
                err instanceof RouterError ? err.code : String(err)
              }`,
      };
    }
  },
});

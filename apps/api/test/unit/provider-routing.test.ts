import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROVIDER_ROUTING_CONFIG,
  openRouterProviderPreferences,
  parseProviderRoutingConfig,
} from "../../src/provider-routing/types";

describe("OpenRouter provider preferences", () => {
  it.each([
    ["lowest_cost", "price"],
    ["fastest_ttft", "latency"],
    ["highest_throughput", "throughput"],
  ] as const)("maps %s to OpenRouter sort=%s", (mode, sort) => {
    const config = parseProviderRoutingConfig({
      mode,
      pinnedProvider: null,
      allowFallbacks: true,
      zdr: true,
      dataCollection: "deny",
    });
    expect(config).not.toBeNull();
    expect(openRouterProviderPreferences(config!, false)).toEqual({
      allow_fallbacks: true,
      data_collection: "deny",
      zdr: true,
      sort,
    });
  });

  it("keeps balanced behavior explicit and capability-safe", () => {
    expect(openRouterProviderPreferences(DEFAULT_PROVIDER_ROUTING_CONFIG, true)).toEqual({
      allow_fallbacks: true,
      data_collection: "allow",
      preferred_max_latency: { p90: 3 },
      require_parameters: true,
    });
  });

  it("combines price ordering with soft latency and throughput floors", () => {
    const config = parseProviderRoutingConfig({
      mode: "lowest_cost",
      pinnedProvider: null,
      allowFallbacks: true,
      zdr: false,
      dataCollection: "allow",
      preferredMaxLatencySeconds: 2.5,
      preferredMinThroughput: 80,
    });
    expect(openRouterProviderPreferences(config!, false)).toEqual({
      allow_fallbacks: true,
      data_collection: "allow",
      sort: "price",
      preferred_max_latency: { p90: 2.5 },
      preferred_min_throughput: { p50: 80 },
    });
    expect(parseProviderRoutingConfig({
      mode: "balanced",
      pinnedProvider: null,
      allowFallbacks: true,
      zdr: false,
      dataCollection: "allow",
      preferredMaxLatencySeconds: 0,
      preferredMinThroughput: null,
    })).toBeNull();
  });
});

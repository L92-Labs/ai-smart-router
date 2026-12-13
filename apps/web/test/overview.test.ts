import { describe, expect, it } from "vitest";
import type { ActivityRow, CatalogStatusResponse, CreditsStatus } from "../app/lib/console-types";
import { deriveAttention } from "../app/lib/attention";
import { buildTrafficFlow, edgeKey, highlightFor, laneOf, nodeId } from "../app/lib/traffic-flow";

let seq = 0;
function row(overrides: Partial<ActivityRow> = {}): ActivityRow {
  seq += 1;
  return {
    id: `act-${seq}`, requestId: `req-${seq}`, keyPseudonym: "aaaaaaaa11112222", modelAlias: "glm-5.3-flash",
    reason: "mode_scored", policyVersion: "default", stream: false, status: 200, upstreamStatus: 200, durationMs: 1200,
    estimatedMicrousd: 5, fallbackCount: 0, cacheStatus: "miss", errorCode: null, streamOutcome: null, mode: "balance",
    pool: "glm", taskClass: "general-generation", riskClass: null, complexityScore: 0.2, taskSubtype: null,
    classifierSource: "local", classifierConfidence: null, policySource: null, affinity: null, attempts: 1, escalations: 0,
    experimentId: null, cohort: null, adaptiveRunId: null, adaptiveCohort: null, providerName: null, upstreamModel: null,
    gatewayLogId: null, generationId: null, finishReason: "stop", inputTokens: 10, outputTokens: 10, reasoningTokens: null,
    cacheReadTokens: null, timeToFirstTokenMs: null, actualMicrousd: null, costKind: "catalog_estimate",
    attemptTimeline: [{ alias: "glm-5.3-flash", upstreamModel: "z-ai/glm-5.3-flash", status: 200, durationMs: 1200, lane: "zai" }],
    routerDecisionMs: null, upstreamHeadersMs: null, upstreamTtftMs: null, providerRoutingMode: null, openrouterLatencyMs: null,
    openrouterGenerationMs: null, openrouterModerationMs: null, openrouterNumFetches: null, openrouterRouter: null,
    openrouterUpstreamId: null, openrouterServiceTier: null, createdAt: 1_700_000_000_000 - seq, contentCaptured: false,
    ...overrides,
  };
}

const failed = (overrides: Partial<ActivityRow> = {}): ActivityRow => row({
  status: 502, upstreamStatus: 502, errorCode: "upstream_error", modelAlias: "claude-fable-5", mode: "intelligence",
  attemptTimeline: [
    { alias: "claude-fable-5", upstreamModel: "anthropic/claude-fable-5", status: 502, durationMs: 400, lane: "anthropic" },
    { alias: "claude-fable-5", upstreamModel: "anthropic/claude-fable-5", status: 502, durationMs: 200, lane: "openrouter" },
  ],
  ...overrides,
});

describe("traffic flow", () => {
  it("counts requests and failures per node and edge", () => {
    const flow = buildTrafficFlow([row(), row(), failed()]);
    expect(flow.total).toBe(3);
    expect(flow.columns.mode.map((node) => [node.label, node.count, node.errors])).toEqual([["balance", 2, 0], ["intelligence", 1, 1]]);
    const toLane = flow.edges.find((edge) => edge.from === nodeId("model", "claude-fable-5"));
    expect(toLane).toMatchObject({ to: nodeId("lane", "openrouter"), count: 1, errors: 1 });
  });

  it("uses the last attempted lane and treats missing timelines as OpenRouter", () => {
    expect(laneOf(failed())).toBe("openrouter");
    expect(laneOf(row({ attemptTimeline: null }))).toBe("openrouter");
    expect(laneOf(row())).toBe("zai");
  });

  it("labels caller-pinned rows instead of inventing a mode", () => {
    const flow = buildTrafficFlow([row({ mode: null })]);
    expect(flow.columns.mode[0].label).toBe("pinned");
  });

  it("folds low-traffic values into one node and keeps edges consistent", () => {
    const rows = ["a", "b", "c", "d", "e", "f"].map((model, index) => row({ modelAlias: model, durationMs: index }));
    const flow = buildTrafficFlow([...rows, row({ modelAlias: "a" })], 3);
    expect(flow.columns.model.map((node) => node.label)).toEqual(["a", "b", "4 more"]);
    const ids = new Set(Object.values(flow.columns).flat().map((node) => node.id));
    for (const edge of flow.edges) {
      expect(ids.has(edge.from)).toBe(true);
      expect(ids.has(edge.to)).toBe(true);
    }
    expect(flow.columns.model.reduce((sum, node) => sum + node.count, 0)).toBe(7);
  });

  it("highlights only recorded paths through the selected node", () => {
    const rows = [row(), failed()];
    const { nodes, edges } = highlightFor(rows, nodeId("mode", "intelligence"));
    expect(nodes.has(nodeId("model", "claude-fable-5"))).toBe(true);
    expect(nodes.has(nodeId("model", "glm-5.3-flash"))).toBe(false);
    expect(edges.has(edgeKey(nodeId("model", "claude-fable-5"), nodeId("lane", "openrouter")))).toBe(true);
    expect(edges.has(edgeKey(nodeId("model", "glm-5.3-flash"), nodeId("lane", "zai")))).toBe(false);
  });
});

const catalog = (entries: Partial<NonNullable<CatalogStatusResponse["snapshot"]>["entries"][number]>[], stale = false): CatalogStatusResponse => ({
  snapshot: {
    fetchedAt: 1, catalogVersion: "c1", routingSource: "compiled_allowlist",
    entries: entries.map((entry) => ({ alias: "glm-5.3", upstreamModel: "z-ai/glm-5.3", available: true, inputUsdPerMtok: 1, outputUsdPerMtok: 1, contextWindow: 1, maxOutputTokens: 1, tools: true, structuredOutputs: true, pricingChanged: false, limitsReduced: false, ...entry })),
  },
  stale,
  safety: { routingSource: "compiled_allowlist", remoteMayAddModels: false, remoteMayChangeRouting: false },
});

const credits = (remainingUsd: number | null, reason: CreditsStatus["openrouterUnavailableReason"] = null): CreditsStatus => ({
  openrouter: remainingUsd === null ? null : { totalCreditsUsd: 10, totalUsageUsd: 10 - remainingUsd, remainingUsd, keyLimitUsd: null, keyUsageUsd: null, keyRemainingUsd: null, keyLabel: null },
  openrouterUnavailableReason: reason, openaiUsage: null, openaiUnavailableReason: null,
  mistralBudget: null, mistralUnavailableReason: "not_configured",
  zaiQuota: null, zaiUnavailableReason: null,
  providers: { openrouter: reason !== "not_configured", openai: false, anthropic: false, zai: true, mistral: false },
  directLanesEnabled: true, decisionModel: { enabled: false, projects: [] }, fetchedAtMs: 1, cacheHit: false,
});

describe("needs attention", () => {
  const base = { catalog: catalog([{}]), credits: credits(20), guardrail: null, runningExperiment: null };

  it("is empty when traffic, credit, and catalog are healthy", () => {
    expect(deriveAttention({ ...base, activity: [row(), row()] })).toEqual([]);
  });

  it("links a single failure straight to that request", () => {
    const bad = failed();
    const [item] = deriveAttention({ ...base, activity: [bad, row()] });
    expect(item).toMatchObject({ id: "failed-requests", tone: "error" });
    expect(item.title).toContain("claude-fable-5 returned 502");
    expect(item.actions).toEqual([{ label: "Open request", target: { kind: "request", requestId: bad.id } }]);
  });

  it("offers the error view when several requests failed", () => {
    const [item] = deriveAttention({ ...base, activity: [failed(), failed(), row()] });
    expect(item.actions.map((action) => action.target)).toContainEqual({ kind: "requests", view: "errors" });
  });

  it("flags low credit, missing credential, drift, staleness, and empty traffic with an action each", () => {
    const items = deriveAttention({ ...base, activity: [], credits: credits(1.5), catalog: catalog([{ pricingChanged: true }, { alias: "x", available: false }], true) });
    expect(items.map((item) => item.id)).toEqual(["openrouter-low", "catalog-unavailable", "catalog-drift", "catalog-stale", "no-traffic"]);
    for (const item of items) expect(item.actions.length).toBeGreaterThan(0);
    const missing = deriveAttention({ ...base, activity: [row()], credits: credits(null, "not_configured") });
    expect(missing[0].id).toBe("openrouter-missing");
  });

  it("raises fallbacks only above 10% of at least 10 requests", () => {
    const healthy = Array.from({ length: 9 }, () => row());
    expect(deriveAttention({ ...base, activity: [...healthy, row({ fallbackCount: 1 })] }).map((item) => item.id)).not.toContain("fallbacks");
    expect(deriveAttention({ ...base, activity: [...healthy, row({ fallbackCount: 1 }), row({ fallbackCount: 1 })] }).map((item) => item.id)).toContain("fallbacks");
  });
});

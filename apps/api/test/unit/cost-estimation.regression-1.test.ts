import { describe, expect, it } from "vitest";
import { staticCatalog } from "../../src/catalog/catalog";
import { eligibleCandidates } from "../../src/routing/engine";
import type { RequestFeatures } from "../../src/routing/features";
import { DEFAULT_POLICY } from "../../src/routing/policy";

// Regression: ISSUE-005 — Sol Pro bills a fixed provider prompt envelope that
// the caller-content-only estimate omitted.
// Found by /qa on 2026-09-08.
// Report: .gstack/qa-reports/qa-report-workers-dev-2026-08-31.md
describe("provider billing-envelope cost estimates", () => {
  it("includes the catalog-owned Sol Pro input-token overhead", () => {
    const features: RequestFeatures = {
      endpoint: "chat",
      modality: "text",
      tools: false,
      structuredOutput: false,
      approxContextTokens: 9,
      approxOutputTokens: 8,
      sessionDepth: 1,
      taskClass: "general-generation",
      taskSubtype: "general-generation",
      classifierSource: "local",
      classifierConfidence: 0.8,
      riskClass: "low",
      complexityScore: 0.3,
      qualityFloor: null,
      maxCostMicrousd: null,
      personalized: false,
      deterministic: true,
      deadlineMs: 120_000,
      deadlineExplicit: false,
      streaming: false,
    };

    const ultra = eligibleCandidates({
      catalog: staticCatalog,
      policy: DEFAULT_POLICY,
      allowlist: new Set(["gpt-6.2-sol-ultra"]),
      features,
    })[0];

    // OpenRouter 2026-09-08 list price: (9 + 1,504) * $2/M input
    // plus 8 * $10/M output = $0.003106.
    expect(ultra?.expectedCostUsd).toBeCloseTo(0.003106, 9);
  });

  it("includes the provider prompt envelope in context-window eligibility", () => {
    const features: RequestFeatures = {
      endpoint: "chat",
      modality: "text",
      tools: false,
      structuredOutput: false,
      approxContextTokens: 1_049_000,
      approxOutputTokens: 1,
      sessionDepth: 1,
      taskClass: "general-generation",
      taskSubtype: "general-generation",
      classifierSource: "local",
      classifierConfidence: 0.8,
      riskClass: "low",
      complexityScore: 0.3,
      qualityFloor: null,
      maxCostMicrousd: null,
      personalized: false,
      deterministic: true,
      deadlineMs: 120_000,
      deadlineExplicit: false,
      streaming: false,
    };

    expect(eligibleCandidates({
      catalog: staticCatalog,
      policy: DEFAULT_POLICY,
      allowlist: new Set(["gpt-6.2-sol-ultra"]),
      features,
    })).toEqual([]);
  });
});

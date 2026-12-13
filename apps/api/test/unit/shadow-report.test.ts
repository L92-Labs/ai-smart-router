import { describe, expect, it } from "vitest";
import { buildPromotionReport } from "../../src/shadow/report";
import type { ShadowEvaluationRow } from "../../src/shadow/store";

function row(i: number, overrides: Partial<ShadowEvaluationRow> = {}): ShadowEvaluationRow {
  return {
    jobId: `job-${i}`,
    projectId: "project",
    requestId: `request-${i}`,
    taskClass: "general-generation",
    primaryAlias: "glm-5.3",
    shadowAlias: "glm-5.3-flash",
    policyVersion: "v2",
    catalogVersion: "catalog-3",
    validatorVersion: "shadow-validator-1",
    primaryValid: true,
    shadowValid: true,
    shadowLatencyMs: i + 1,
    providerStatus: 200,
    failureCode: null,
    estimatedMicrousd: 50,
    primaryEstimatedMicrousd: 100,
    actualMicrousd: 45,
    primaryCacheStatus: i % 2 === 0 ? "eligible" : "skip",
    shadowCacheStatus: "skip",
    contentCaptured: i % 3 === 0,
    createdAt: 1_700_000_000_000 + i,
    ...overrides,
    spendDay: overrides.spendDay ?? "2023-11-14",
  };
}

describe("offline promotion reports", () => {
  it("reports empty evidence without NaN or false confidence", () => {
    const report = buildPromotionReport([]);
    expect(report.decision).toBe("insufficient_evidence");
    expect(report.sampleSize).toBe(0);
    expect(report.quality.passRate).toBeNull();
    expect(report.quality.wilson95).toBeNull();
    expect(report.latency.meanMs).toBeNull();
    expect(report.failures.rate).toBeNull();
    expect(JSON.stringify(report)).not.toContain("NaN");
  });

  it("includes sample, uncertainty, latency, cost, cache, and capture evidence", () => {
    const report = buildPromotionReport(Array.from({ length: 30 }, (_, i) => row(i)));
    expect(report.decision).toBe("candidate");
    expect(report.sampleSize).toBe(30);
    expect(report.pairedValidatorSamples).toBe(30);
    expect(report.quality.passRate).toBe(1);
    expect(report.quality.wilson95?.[0]).toBeGreaterThan(0.88);
    expect(report.pairedQuality).toEqual({
      samples: 30,
      shadowWins: 0,
      primaryWins: 0,
      agreements: 30,
      passRateDelta: 0,
    });
    expect(report.latency.meanMs).toBe(15.5);
    expect(report.latency.p95Ms).toBe(29);
    expect(report.cost.estimatedRatio).toBe(0.5);
    expect(report.cache.primary).toEqual({ eligible: 15, skip: 15 });
    expect(report.cache.shadow).toEqual({ skip: 30 });
    expect(report.contentCapturedSamples).toBe(10);
  });

  it("holds candidates that violate quality/failure/cost guardrails", () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(i, {
      shadowValid: i < 20,
      failureCode: i < 5 ? "provider_failure" : null,
      estimatedMicrousd: 150,
    }));
    const report = buildPromotionReport(rows);
    expect(report.decision).toBe("hold");
    expect(report.failures.rate).toBeCloseTo(5 / 30);
    expect(report.cost.estimatedRatio).toBe(1.5);
    expect(report.quality.passRate).toBeCloseTo(2 / 3);
  });

  it("keeps small perfect samples insufficient", () => {
    const report = buildPromotionReport(Array.from({ length: 5 }, (_, i) => row(i)));
    expect(report.decision).toBe("insufficient_evidence");
    expect(report.limitations).toContain("sample_size_below_guardrail");
  });
});

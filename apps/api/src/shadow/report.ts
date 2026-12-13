/** Deterministic offline promotion reports with explicit uncertainty. */
import type { ShadowEvaluationRow } from "./store";

export type PromotionDecision = "insufficient_evidence" | "hold" | "candidate";

export interface PromotionGuardrails {
  minSamples: number;
  minValidatorPassRate: number;
  maxFailureRate: number;
  maxEstimatedCostRatio: number;
}

export const DEFAULT_PROMOTION_GUARDRAILS: PromotionGuardrails = {
  minSamples: 30,
  minValidatorPassRate: 0.9,
  maxFailureRate: 0.05,
  maxEstimatedCostRatio: 1,
};

export interface PromotionReport {
  decision: PromotionDecision;
  sampleSize: number;
  pairedValidatorSamples: number;
  contentCapturedSamples: number;
  quality: { passRate: number | null; wilson95: [number, number] | null };
  pairedQuality: {
    samples: number;
    shadowWins: number;
    primaryWins: number;
    agreements: number;
    passRateDelta: number | null;
  };
  latency: { meanMs: number | null; p95Ms: number | null };
  failures: { count: number; rate: number | null };
  cost: {
    shadowEstimatedMicrousd: number;
    shadowActualMicrousd: number;
    primaryEstimatedMicrousd: number;
    estimatedRatio: number | null;
  };
  cache: { primary: Record<string, number>; shadow: Record<string, number> };
  limitations: string[];
}

function wilson95(successes: number, total: number): [number, number] | null {
  if (total <= 0) return null;
  const z = 1.959963984540054;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denominator;
  const margin =
    (z / denominator) *
    Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

function percentile95(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? null;
}

function counts(values: string[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return result;
}

export function buildPromotionReport(
  rows: readonly ShadowEvaluationRow[],
  guardrails: PromotionGuardrails = DEFAULT_PROMOTION_GUARDRAILS,
): PromotionReport {
  const sampleSize = rows.length;
  const validated = rows.filter((row) => row.shadowValid !== null);
  const passes = validated.filter((row) => row.shadowValid === true).length;
  const paired = rows.filter((row) => row.primaryValid !== null && row.shadowValid !== null).length;
  const pairedRows = rows.filter(
    (row): row is ShadowEvaluationRow & { primaryValid: boolean; shadowValid: boolean } =>
      row.primaryValid !== null && row.shadowValid !== null,
  );
  const shadowWins = pairedRows.filter((row) => !row.primaryValid && row.shadowValid).length;
  const primaryWins = pairedRows.filter((row) => row.primaryValid && !row.shadowValid).length;
  const agreements = pairedRows.filter((row) => row.primaryValid === row.shadowValid).length;
  const primaryPassRate = pairedRows.length === 0
    ? null
    : pairedRows.filter((row) => row.primaryValid).length / pairedRows.length;
  const shadowPairedPassRate = pairedRows.length === 0
    ? null
    : pairedRows.filter((row) => row.shadowValid).length / pairedRows.length;
  const latencies = rows.flatMap((row) => row.shadowLatencyMs === null ? [] : [row.shadowLatencyMs]);
  const failures = rows.filter((row) => row.failureCode !== null).length;
  const shadowEstimated = rows.reduce((sum, row) => sum + row.estimatedMicrousd, 0);
  const shadowActual = rows.reduce((sum, row) => sum + (row.actualMicrousd ?? row.estimatedMicrousd), 0);
  const primaryEstimated = rows.reduce((sum, row) => sum + row.primaryEstimatedMicrousd, 0);
  const passRate = validated.length === 0 ? null : passes / validated.length;
  const failureRate = sampleSize === 0 ? null : failures / sampleSize;
  const estimatedRatio = primaryEstimated === 0 ? null : shadowEstimated / primaryEstimated;
  const limitations: string[] = [];
  if (paired < sampleSize) limitations.push("primary_output_not_available_for_all_samples");
  if (rows.some((row) => row.actualMicrousd === null)) limitations.push("actual_usage_missing_for_some_samples");
  if (sampleSize < guardrails.minSamples) limitations.push("sample_size_below_guardrail");

  let decision: PromotionDecision = "insufficient_evidence";
  if (sampleSize >= guardrails.minSamples && passRate !== null && failureRate !== null) {
    decision =
      passRate >= guardrails.minValidatorPassRate &&
      failureRate <= guardrails.maxFailureRate &&
      estimatedRatio !== null && estimatedRatio <= guardrails.maxEstimatedCostRatio
        ? "candidate"
        : "hold";
  }

  return {
    decision,
    sampleSize,
    pairedValidatorSamples: paired,
    contentCapturedSamples: rows.filter((row) => row.contentCaptured).length,
    quality: { passRate, wilson95: wilson95(passes, validated.length) },
    pairedQuality: {
      samples: pairedRows.length,
      shadowWins,
      primaryWins,
      agreements,
      passRateDelta:
        primaryPassRate === null || shadowPairedPassRate === null
          ? null
          : shadowPairedPassRate - primaryPassRate,
    },
    latency: {
      meanMs: latencies.length === 0
        ? null
        : latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
      p95Ms: percentile95(latencies),
    },
    failures: { count: failures, rate: failureRate },
    cost: {
      shadowEstimatedMicrousd: shadowEstimated,
      shadowActualMicrousd: shadowActual,
      primaryEstimatedMicrousd: primaryEstimated,
      estimatedRatio,
    },
    cache: {
      primary: counts(rows.map((row) => row.primaryCacheStatus)),
      shadow: counts(rows.map((row) => row.shadowCacheStatus)),
    },
    limitations,
  };
}

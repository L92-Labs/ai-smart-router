export interface CoverageMetric {
  pct: number;
}

export type CoverageThresholds = Record<"statements" | "branches" | "functions" | "lines", number>;
export type CoverageSummary = Record<keyof CoverageThresholds, CoverageMetric>;

export declare const COVERAGE_THRESHOLDS: Readonly<CoverageThresholds>;
export declare function coverageFailures(
  summary: CoverageSummary,
  thresholds?: CoverageThresholds,
): string[];
export declare function mergeCoverage(root?: string): Promise<CoverageSummary>;

/**
 * Optional missing-metadata classifier (Stage 5, ADR-0011 D3).
 *
 * Interface ONLY — OFF by default. Nothing in the default runtime or in
 * tests invokes a classifier; deterministic features are always used. A
 * future implementation may only *fill missing* deterministic task/risk
 * metadata (never override explicit values or policy) and must be enabled
 * by a later ADR with measured net benefit over its cost and latency. The
 * classifier cost component of the ledger is zero while disabled.
 */
import type { RiskClass, TaskClass } from "../routing/policy";

/** What a classifier may supply: only missing metadata fields. */
export interface MissingMetadataHint {
  task?: TaskClass;
  risk?: RiskClass;
}

export interface MissingMetadataClassifier {
  readonly name: string;
  /**
   * Best-effort metadata completion. Implementations must be bounded,
   * offline-testable, and must never receive or return prompt content.
   * Returning null means "no hint"; the caller keeps deterministic
   * features (which is also the default behavior when disabled).
   */
  classify(input: ClassifierInput): Promise<MissingMetadataHint | null>;
}

export interface ClassifierInput {
  /** Deterministic, content-free features already extracted. */
  readonly deterministic: {
    tools: boolean;
    structuredOutput: boolean;
    approxContextTokens: number;
    sessionDepth: number;
  };
}

/** The always-off implementation: no hint, no cost, no network. */
export const DISABLED_CLASSIFIER: MissingMetadataClassifier = {
  name: "disabled",
  classify: () => Promise.resolve(null),
};

/** Classifier presence is feature-flagged off; the ledger reads this. */
export const CLASSIFIER_MICROUSD_WHEN_DISABLED = 0;

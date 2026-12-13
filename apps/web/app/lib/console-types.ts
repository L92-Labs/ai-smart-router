/**
 * Admin API response shapes shared by the console page and its components.
 * Mirrors apps/api admin routes; keep in sync with the API.
 */
import type { ModelPool } from "@ai-smart-router/shared";

export interface Guardrails {
  schema: number;
  minSample: number;
  qualityMargin: number;
  maxErrorRateDelta: number;
  maxP95RegressionPct: number;
  treatmentSpendCapMicrousd: number;
}

export interface ExperimentRow {
  id: string;
  name: string;
  state: "draft" | "running" | "stopped" | "completed";
  scope: "request" | "session";
  controlSelector: string;
  treatmentPolicyVersion: string;
  allocationBps: number;
  guardrails: Guardrails | null;
  guardrailsValid: boolean;
  createdAt: number;
  startedAt: number | null;
  stoppedAt: number | null;
  stoppedReason: string | null;
}

export interface CohortEvidence {
  cohort: string;
  n: number;
  errorRate: number;
  p95DurationMs: number | null;
  meanReward: number | null;
  spendMicrousd: number;
}

export interface GuardrailStatus {
  experimentId: string;
  state: string;
  guardrailsValid: boolean;
  decision: { decision: "hold" | "stop"; breached: string[] };
  evidence: { control: CohortEvidence; treatment: CohortEvidence } | null;
}

export interface ActivityRow {
  id: string;
  requestId: string;
  keyPseudonym: string;
  modelAlias: string;
  reason: string;
  policyVersion: string;
  stream: boolean;
  status: number;
  upstreamStatus: number | null;
  durationMs: number;
  estimatedMicrousd: number;
  fallbackCount: number;
  cacheStatus: string;
  errorCode: string | null;
  streamOutcome: string | null;
  mode: string | null;
  pool: ModelPool;
  taskClass: string | null;
  riskClass: string | null;
  complexityScore: number | null;
  taskSubtype: string | null;
  classifierSource: "caller" | "local" | "decision-model" | null;
  classifierConfidence: number | null;
  policySource: string | null;
  affinity: string | null;
  attempts: number;
  escalations: number;
  experimentId: string | null;
  cohort: string | null;
  adaptiveRunId: string | null;
  adaptiveCohort: string | null;
  providerName: string | null;
  upstreamModel: string | null;
  gatewayLogId: string | null;
  generationId: string | null;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  timeToFirstTokenMs: number | null;
  actualMicrousd: number | null;
  costKind: "catalog_estimate" | "provider_reported";
  attemptTimeline: Array<{ alias: string; upstreamModel: string; status: number | null; errorCode?: string; durationMs: number; lane?: string }> | null;
  routerDecisionMs: number | null;
  upstreamHeadersMs: number | null;
  upstreamTtftMs: number | null;
  providerRoutingMode: string | null;
  openrouterLatencyMs: number | null;
  openrouterGenerationMs: number | null;
  openrouterModerationMs: number | null;
  openrouterNumFetches: number | null;
  openrouterRouter: string | null;
  openrouterUpstreamId: string | null;
  openrouterServiceTier: string | null;
  createdAt: number;
  contentCaptured: false;
}

export interface CatalogStatusResponse {
  snapshot: null | {
    fetchedAt: number;
    catalogVersion: string;
    routingSource: "compiled_allowlist";
    entries: Array<{
      alias: string;
      upstreamModel: string;
      available: boolean;
      inputUsdPerMtok: number | null;
      outputUsdPerMtok: number | null;
      contextWindow: number | null;
      maxOutputTokens: number | null;
      tools: boolean | null;
      structuredOutputs: boolean | null;
      pricingChanged: boolean;
      limitsReduced: boolean;
    }>;
  };
  stale: boolean;
  safety: { routingSource: "compiled_allowlist"; remoteMayAddModels: false; remoteMayChangeRouting: false };
}

export interface OpenRouterCredits {
  totalCreditsUsd: number | null;
  totalUsageUsd: number | null;
  remainingUsd: number | null;
  keyLimitUsd: number | null;
  keyUsageUsd: number | null;
  keyRemainingUsd: number | null;
  keyLabel: string | null;
}

export interface MistralBudgetBucket {
  usedPct: number | null;
  initial: number | null;
  remaining: number | null;
  resetAtMs: number | null;
}

export interface MistralBudget {
  currency: string;
  api: MistralBudgetBucket;
  vibe: MistralBudgetBucket | null;
  paygEnabled: boolean | null;
}

export interface ZaiQuotaWindow {
  kind: "session_5h" | "weekly";
  used: number | null;
  limit: number | null;
  remaining: number | null;
  pct: number | null;
  resetAtMs: number | null;
}

export interface ZaiQuota {
  windows: readonly ZaiQuotaWindow[];
}

/**
 * Provider wallet + credential status from `/admin/credits` (ADR-0028/0042).
 * Credential values never leave the Worker — this is presence and wallet
 * numbers only.
 */
export interface CreditsStatus {
  openrouter: OpenRouterCredits | null;
  openrouterUnavailableReason: "not_configured" | "unavailable" | "invalid_response" | null;
  /** OpenAI trailing spend; null unless an Admin key queried the costs API. */
  openaiUsage: { windowDays: number; totalUsageUsd: number; source: "admin_key" } | null;
  openaiUnavailableReason: "not_configured" | "requires_admin_key" | "unavailable" | null;
  mistralBudget: MistralBudget | null;
  mistralUnavailableReason: "not_configured" | "unavailable" | "invalid_response" | "exhausted" | null;
  zaiQuota: ZaiQuota | null;
  zaiUnavailableReason: "not_configured" | "unavailable" | "invalid_response" | "exhausted" | null;
  providers: { openrouter: boolean; openai: boolean; anthropic: boolean; zai: boolean; mistral: boolean };
  directLanesEnabled: boolean;
  decisionModel: { enabled: boolean; projects: readonly string[] };
  fetchedAtMs: number;
  cacheHit: boolean;
}

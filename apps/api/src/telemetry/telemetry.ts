/**
 * Telemetry abstraction for request metrics. Metadata only — never
 * prompts, completions, keys, or credentials (ADR-0005). The default
 * sink emits one structured JSON log line per request; when an
 * Analytics Engine binding is present it also writes an aggregate
 * data point. New sinks (queues, D1 samples) implement the same
 * interface without touching the request path.
 */
import type { AppEnv } from "../config";
import type { ModelPool } from "@ai-smart-router/shared";
import type { StreamOutcome } from "../providers/observe";
import type { ProviderTelemetry } from "../providers/observe";
import type { ProviderLane } from "../providers/lane";
import { D1ActivityStore } from "../activity/store";
import { fetchOpenRouterGenerationEventually } from "../providers/openrouter-generation";

export interface RouterRequestMetrics {
  requestId: string;
  /** Internal project id for the project-scoped D1 activity row; never logged. */
  projectId: string;
  projectPseudonym: string;
  keyId: string;
  modelAlias: string;
  reason: string;
  policyVersion: string;
  stream: boolean;
  status: number;
  upstreamStatus: number | null;
  durationMs: number;
  /** Catalog estimate across all attempted routes; never presented as provider billing. */
  estimatedMicrousd: number;
  fallbackCount: number;
  cacheStatus: string;
  errorCode?: string;
  /** How the response body actually ended; present once the body settles. */
  streamOutcome?: StreamOutcome;
  /** Stage-2 routing metadata (ADR-0008 D9) — all metadata-only. */
  mode?: string;
  pool?: ModelPool;
  taskClass?: string;
  riskClass?: string;
  complexityScore?: number;
  taskSubtype?: string;
  classifierSource?: "caller" | "local" | "decision-model";
  classifierConfidence?: number;
  policySource?: string;
  affinity?: string;
  attempts?: number;
  escalations?: number;
  /** Stage-4 experiment enrollment (ADR-0010 D2) — opaque id + cohort. */
  experiment?: string;
  cohort?: string;
  /** Stage-5 adaptive overlay (ADR-0011 D9) — opaque run + cohort. */
  adaptiveRun?: string;
  adaptiveCohort?: string;
  provider?: ProviderTelemetry;
  upstreamModel?: string;
  gatewayLogId?: string;
  providerRoutingMode?: string;
  /** Serving lane for the committed attempt (ADR-0028); absent = legacy. */
  providerLane?: ProviderLane;
  /** Active routing profile id (ADR-0031); absent = none. */
  routingProfile?: string;
  attemptTimeline?: ReadonlyArray<{
    alias: string;
    upstreamModel: string;
    status: number | null;
    errorCode?: string;
    durationMs: number;
    lane?: string;
  }>;
}

export interface TelemetrySink {
  recordRequest(metrics: RouterRequestMetrics): Promise<void>;
}

/** Structured log line, schema-compatible with src/logger.ts. */
function emitLogLine(metrics: RouterRequestMetrics): void {
  console.log(
    JSON.stringify({
      level: metrics.status < 500 ? "info" : "error",
      ts: Date.now(),
      requestId: metrics.requestId,
      message: "router_request",
      project: metrics.projectPseudonym,
      keyId: metrics.keyId,
      model: metrics.modelAlias,
      reason: metrics.reason,
      policyVersion: metrics.policyVersion,
      stream: metrics.stream,
      status: metrics.status,
      upstreamStatus: metrics.upstreamStatus,
      durationMs: metrics.durationMs,
      fallbackCount: metrics.fallbackCount,
      cacheStatus: metrics.cacheStatus,
      ...(metrics.errorCode === undefined ? null : { errorCode: metrics.errorCode }),
      ...(metrics.streamOutcome === undefined ? null : { streamOutcome: metrics.streamOutcome }),
      ...(metrics.mode === undefined ? null : { mode: metrics.mode }),
      ...(metrics.pool === undefined ? null : { pool: metrics.pool }),
      ...(metrics.taskClass === undefined ? null : { taskClass: metrics.taskClass }),
      ...(metrics.riskClass === undefined ? null : { riskClass: metrics.riskClass }),
      ...(metrics.complexityScore === undefined ? null : { complexityScore: metrics.complexityScore }),
      ...(metrics.taskSubtype === undefined ? null : { taskSubtype: metrics.taskSubtype }),
      ...(metrics.classifierSource === undefined ? null : { classifierSource: metrics.classifierSource }),
      ...(metrics.classifierConfidence === undefined ? null : { classifierConfidence: metrics.classifierConfidence }),
      ...(metrics.policySource === undefined ? null : { policySource: metrics.policySource }),
      ...(metrics.affinity === undefined ? null : { affinity: metrics.affinity }),
      ...(metrics.attempts === undefined ? null : { attempts: metrics.attempts }),
      ...(metrics.escalations === undefined ? null : { escalations: metrics.escalations }),
      ...(metrics.experiment === undefined ? null : { experiment: metrics.experiment }),
      ...(metrics.cohort === undefined ? null : { cohort: metrics.cohort }),
      ...(metrics.adaptiveRun === undefined ? null : { adaptiveRun: metrics.adaptiveRun }),
      ...(metrics.adaptiveCohort === undefined ? null : { adaptiveCohort: metrics.adaptiveCohort }),
      ...(metrics.provider?.providerName === undefined ? null : { provider: metrics.provider.providerName }),
      ...(metrics.provider?.upstreamModel === undefined ? null : { upstreamModel: metrics.provider.upstreamModel }),
      ...(metrics.provider?.inputTokens === undefined ? null : { inputTokens: metrics.provider.inputTokens }),
      ...(metrics.provider?.outputTokens === undefined ? null : { outputTokens: metrics.provider.outputTokens }),
      ...(metrics.provider?.actualMicrousd === undefined ? null : { actualMicrousd: metrics.provider.actualMicrousd }),
      ...(metrics.gatewayLogId === undefined ? null : { gatewayLogId: metrics.gatewayLogId }),
      ...(metrics.providerRoutingMode === undefined ? null : { providerRoutingMode: metrics.providerRoutingMode }),
      ...(metrics.providerLane === undefined ? null : { providerLane: metrics.providerLane }),
      ...(metrics.routingProfile === undefined ? null : { routingProfile: metrics.routingProfile }),
    }),
  );
}

function writeAnalytics(env: AppEnv, metrics: RouterRequestMetrics): void {
  try {
    env.ANALYTICS?.writeDataPoint({
      indexes: [metrics.projectPseudonym],
      blobs: [
        metrics.modelAlias,
        metrics.reason,
        metrics.policyVersion,
        String(metrics.stream),
        metrics.cacheStatus,
        metrics.errorCode ?? "",
        metrics.experiment ?? "",
        metrics.cohort ?? "",
      ],
      doubles: [metrics.durationMs, metrics.status],
    });
  } catch {
    // Analytics must never break the request path.
  }
}

/** Build the telemetry sink for a request. */
export function createTelemetry(env: AppEnv): TelemetrySink {
  return {
    recordRequest: async (metrics) => {
      emitLogLine(metrics);
      writeAnalytics(env, metrics);
      const store = new D1ActivityStore(env.DB);
      await store.insert({
        id: crypto.randomUUID(),
        projectId: metrics.projectId,
        requestId: metrics.requestId,
        keyId: metrics.keyId,
        modelAlias: metrics.modelAlias,
        reason: metrics.reason,
        policyVersion: metrics.policyVersion,
        stream: metrics.stream,
        status: metrics.status,
        upstreamStatus: metrics.upstreamStatus,
        durationMs: metrics.durationMs,
        estimatedMicrousd: metrics.estimatedMicrousd,
        fallbackCount: metrics.fallbackCount,
        cacheStatus: metrics.cacheStatus,
        errorCode: metrics.errorCode ?? null,
        streamOutcome: metrics.streamOutcome ?? null,
        mode: metrics.mode ?? null,
        pool: metrics.pool ?? "all",
        taskClass: metrics.taskClass ?? null,
        riskClass: metrics.riskClass ?? null,
        complexityScore: metrics.complexityScore ?? null,
        taskSubtype: metrics.taskSubtype ?? null,
        classifierSource: metrics.classifierSource ?? null,
        classifierConfidence: metrics.classifierConfidence ?? null,
        policySource: metrics.policySource ?? null,
        affinity: metrics.affinity ?? null,
        attempts: metrics.attempts ?? 0,
        escalations: metrics.escalations ?? 0,
        experimentId: metrics.experiment ?? null,
        cohort: metrics.cohort ?? null,
        adaptiveRunId: metrics.adaptiveRun ?? null,
        adaptiveCohort: metrics.adaptiveCohort ?? null,
        providerName: metrics.provider?.providerName ?? null,
        upstreamModel: metrics.provider?.upstreamModel ?? metrics.upstreamModel ?? null,
        gatewayLogId: metrics.gatewayLogId ?? null,
        generationId: metrics.provider?.generationId ?? null,
        finishReason: metrics.provider?.finishReason ?? null,
        inputTokens: metrics.provider?.inputTokens ?? null,
        outputTokens: metrics.provider?.outputTokens ?? null,
        reasoningTokens: metrics.provider?.reasoningTokens ?? null,
        cacheReadTokens: metrics.provider?.cacheReadTokens ?? null,
        timeToFirstTokenMs: metrics.provider?.timeToFirstTokenMs ?? null,
        actualMicrousd: metrics.provider?.actualMicrousd ?? null,
        costKind: metrics.provider?.actualMicrousd === undefined
          ? "catalog_estimate"
          : "provider_reported",
        attemptTimeline: metrics.attemptTimeline === undefined
          ? null
          : JSON.stringify(metrics.attemptTimeline),
        routerDecisionMs: metrics.provider?.routerDecisionMs ?? null,
        upstreamHeadersMs: metrics.provider?.upstreamHeadersMs ?? null,
        upstreamTtftMs: metrics.provider?.upstreamTimeToFirstTokenMs ?? null,
        providerRoutingMode: metrics.providerRoutingMode ?? null,
        openrouterLatencyMs: null,
        openrouterGenerationMs: null,
        openrouterModerationMs: null,
        openrouterNumFetches: null,
        openrouterRouter: null,
        openrouterUpstreamId: null,
        openrouterServiceTier: null,
        createdAt: Date.now(),
      });
      const generationId = metrics.provider?.generationId;
      if (
        generationId !== undefined &&
        (metrics.providerLane === undefined || metrics.providerLane === "openrouter") &&
        env.UPSTREAM === undefined &&
        typeof env.OPENROUTER_API_KEY === "string" &&
        env.OPENROUTER_API_KEY.length > 0
      ) {
        const metadata = await fetchOpenRouterGenerationEventually(env.OPENROUTER_API_KEY, generationId);
        if (metadata !== null) {
          await store.enrichOpenRouter(metrics.projectId, generationId, metadata);
        }
      }
    },
  };
}

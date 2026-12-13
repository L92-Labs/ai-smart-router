/** Stage-3 Queue consumer: revalidation, at-most-once billing, evaluation. */
import { staticCatalog } from "../catalog/catalog";
import type { AppEnv } from "../config";
import { dayUtc, storesFor } from "../db/repositories";
import { validateRouterEnv } from "../env";
import { resolvePolicy } from "../policy/loader";
import { providerAdapter } from "../providers/openrouter";
import type { ProviderAdapter } from "../providers/types";
import { candidateForAlias, type EngineInput } from "../routing/engine";
import { extractFeatures } from "../routing/features";
import { buildForwardBody } from "../routing/forward";
import { resolveProviderRouting } from "../provider-routing/loader";
import { putEncryptedShadowCapture } from "./capture";
import {
  actualShadowCostMicrousd,
  readShadowResponseCapped,
  validateShadowBody,
} from "./evaluate";
import {
  conservativeShadowCostMicrousd,
  deriveShadowJobId,
  deriveShadowSample,
  shadowIdentityParts,
} from "./producer";
import { D1ShadowStore, type ShadowEvaluationWrite, type ShadowStore } from "./store";
import {
  parseShadowQueueMessage,
  SHADOW_MESSAGE_MAX_BYTES,
  SHADOW_VALIDATOR_VERSION,
  shadowMessageBytes,
  type ShadowQueueMessage,
} from "./types";

export type ShadowProcessDisposition = "ack" | "retry";

export interface ShadowConsumerDependencies {
  env: AppEnv;
  store?: ShadowStore;
  adapter?: ProviderAdapter;
  now?: () => number;
}

function baseEvaluation(
  message: ShadowQueueMessage,
  nowMs: number,
  spendDay: string,
): Omit<ShadowEvaluationWrite,
  "shadowValid" | "shadowLatencyMs" | "providerStatus" | "failureCode" |
  "actualMicrousd" | "contentCaptured"> {
  return {
    jobId: message.job_id,
    projectId: message.project_id,
    requestId: message.request_id,
    taskClass: message.task_class,
    primaryAlias: message.primary_alias,
    shadowAlias: message.shadow_alias,
    policyVersion: message.policy_version,
    catalogVersion: message.catalog_version,
    validatorVersion: SHADOW_VALIDATOR_VERSION,
    primaryValid: message.primary_completion === undefined
      ? null
      : validateShadowBody(message.primary_completion, message.request),
    estimatedMicrousd: message.estimated_microusd,
    primaryEstimatedMicrousd: message.primary_estimated_microusd,
    primaryCacheStatus: message.primary_cache_status,
    shadowCacheStatus: "skip",
    spendDay,
    createdAt: nowMs,
  };
}

async function recordPreclaimSkip(
  store: ShadowStore,
  message: ShadowQueueMessage,
  state: "skipped_config" | "skipped_policy",
  code: string,
  attempt: number,
  nowMs: number,
): Promise<ShadowProcessDisposition> {
  try {
    await store.recordSkip(message, state, code, attempt, nowMs);
    return "ack";
  } catch {
    return "retry";
  }
}

export async function processShadowMessage(
  raw: unknown,
  deliveryAttempt: number,
  deps: ShadowConsumerDependencies,
): Promise<ShadowProcessDisposition> {
  const message = parseShadowQueueMessage(raw);
  if (message === null || shadowMessageBytes(message) > SHADOW_MESSAGE_MAX_BYTES) return "ack";
  const secret = deps.env.ROUTER_DERIVATION_KEY;
  if (secret === undefined || secret.length === 0) return "ack";

  const store = deps.store ?? new D1ShadowStore(deps.env.DB);
  const now = deps.now ?? Date.now;
  const nowMs = now();

  const parts = await shadowIdentityParts({
    project: { id: message.project_id, environment: message.environment },
    request: message.request,
    requestId: message.request_id,
    policyVersion: message.policy_version,
    primary: { alias: message.primary_alias },
  }, message.shadow_alias);
  const identity = await deriveShadowSample(secret, parts);
  const jobId = await deriveShadowJobId(secret, parts, message.enqueued_at);
  if (jobId !== message.job_id) return "ack";

  let project;
  try {
    project = await store.getProject(message.project_id);
  } catch {
    return "retry";
  }
  if (
    project === null ||
    !project.shadow.enabled ||
    project.shadow.targetAlias !== message.shadow_alias ||
    project.environment !== message.environment ||
    identity.bucket >= project.shadow.sampleBps
  ) {
    return recordPreclaimSkip(store, message, "skipped_config", "shadow_config_changed", deliveryAttempt, nowMs);
  }

  const envValidation = validateRouterEnv(deps.env);
  if (!envValidation.ok) {
    return recordPreclaimSkip(store, message, "skipped_config", "shadow_env_invalid", deliveryAttempt, nowMs);
  }
  if (envValidation.config.killSwitch) {
    return recordPreclaimSkip(store, message, "skipped_config", "shadow_kill_switch", deliveryAttempt, nowMs);
  }
  const maxAgeMs = project.shadow.retentionDays * 86_400_000;
  if (message.enqueued_at > nowMs || nowMs - message.enqueued_at > maxAgeMs) {
    return recordPreclaimSkip(store, message, "skipped_config", "shadow_message_expired", deliveryAttempt, nowMs);
  }

  let resolvedPolicy;
  try {
    resolvedPolicy = await resolvePolicy({
      kv: deps.env.CACHE,
      policies: storesFor(deps.env).policies,
      projectId: message.project_id,
    });
  } catch {
    return "retry";
  }
  if (!resolvedPolicy.authorityHealthy) return "retry";
  if (
    resolvedPolicy.policy.version !== message.policy_version ||
    staticCatalog.version !== message.catalog_version
  ) {
    return recordPreclaimSkip(store, message, "skipped_policy", "shadow_policy_changed", deliveryAttempt, nowMs);
  }

  const features = extractFeatures({
    request: message.request,
    policy: resolvedPolicy.policy,
    routerTotalTimeoutMs: envValidation.config.totalTimeoutMs,
  });
  const engineInput: EngineInput = {
    catalog: staticCatalog,
    policy: resolvedPolicy.policy,
    allowlist: new Set(project.allowedModels),
    features,
  };
  const shadow = candidateForAlias(engineInput, message.shadow_alias);
  const primary = candidateForAlias(engineInput, message.primary_alias);
  if (
    shadow === null ||
    primary === null ||
    features.streaming ||
    features.tools ||
    features.riskClass === "high" ||
    features.taskClass !== message.task_class ||
    features.riskClass !== message.risk_class ||
    message.primary_alias === message.shadow_alias ||
    !project.allowedModels.includes(message.primary_alias)
  ) {
    return recordPreclaimSkip(store, message, "skipped_policy", "shadow_candidate_ineligible", deliveryAttempt, nowMs);
  }
  const currentEstimate = conservativeShadowCostMicrousd(
    { request: message.request, engineInput },
    shadow,
  );
  if (currentEstimate !== message.estimated_microusd) {
    return recordPreclaimSkip(store, message, "skipped_policy", "shadow_cost_mismatch", deliveryAttempt, nowMs);
  }
  const currentPrimaryEstimate = Math.max(0, Math.ceil(primary.expectedCostUsd * 1_000_000));
  if (currentPrimaryEstimate !== message.primary_estimated_microusd) {
    return recordPreclaimSkip(store, message, "skipped_policy", "shadow_primary_cost_mismatch", deliveryAttempt, nowMs);
  }
  if (currentEstimate > project.shadow.perRequestCapMicrousd) {
    return recordPreclaimSkip(store, message, "skipped_config", "shadow_request_cap", deliveryAttempt, nowMs);
  }

  const spendDay = dayUtc(nowMs);
  let claimed: boolean;
  try {
    claimed = await store.claim(message, Math.max(1, deliveryAttempt), nowMs);
  } catch {
    return "retry";
  }
  if (!claimed) return "ack";

  let reserved: boolean;
  try {
    reserved = await store.reserveDaily(
      message.project_id,
      spendDay,
      currentEstimate,
      project.shadow.dailyCapMicrousd,
      nowMs,
    );
  } catch {
    // The claim is intentionally permanent. Retrying cannot issue a call.
    return "ack";
  }
  if (!reserved) {
    await store.recordSkip(message, "skipped_cap", "shadow_daily_cap", deliveryAttempt, nowMs)
      .catch(() => undefined);
    return "ack";
  }

  const adapter = deps.adapter ?? providerAdapter(deps.env);
  const resolvedProviderRouting = await resolveProviderRouting(deps.env, message.project_id);
  await resolvedProviderRouting.snapshotWrite?.catch(() => undefined);
  const providerRouting = resolvedProviderRouting.config;
  const forward = buildForwardBody(message.request, shadow.entry.provider, providerRouting);
  forward.stream = false;
  if (message.request.max_tokens === undefined && message.request.max_completion_tokens === undefined) {
    forward.max_tokens = resolvedPolicy.policy.approxOutputTokensDefault;
  }
  const startedAt = now();
  let response: Response;
  try {
    response = await adapter.chat(
      {
        upstreamModel: shadow.entry.provider.upstreamModel,
        body: JSON.stringify(forward),
        stream: false,
        cacheControl: { mode: "skip" },
      },
      {
        totalTimeoutMs: envValidation.config.totalTimeoutMs,
        firstByteTimeoutMs: envValidation.config.firstByteTimeoutMs,
        idleTimeoutMs: envValidation.config.idleTimeoutMs,
      },
    );
  } catch (error) {
    const failureCode = error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "shadow_provider_failure";
    await store.finish("failed", {
      ...baseEvaluation(message, now(), spendDay),
      shadowValid: null,
      shadowLatencyMs: Math.max(0, now() - startedAt),
      providerStatus: null,
      failureCode,
      actualMicrousd: null,
      contentCaptured: false,
    }, now()).catch(() => undefined);
    // The permanent claim forbids replay after any provider attempt.
    return "ack";
  }

  const buffered = await readShadowResponseCapped(response);
  if (!buffered.ok) {
    await store.finish("failed", {
      ...baseEvaluation(message, now(), spendDay),
      shadowValid: false,
      shadowLatencyMs: Math.max(0, now() - startedAt),
      providerStatus: response.status,
      failureCode: `shadow_${buffered.reason}`,
      actualMicrousd: null,
      contentCaptured: false,
    }, now()).catch(() => undefined);
    return "ack";
  }

  const completedAt = now();
  const shadowValid = validateShadowBody(buffered.text, message.request);
  const actualMicrousd = actualShadowCostMicrousd(
    buffered.text,
    shadow.entry,
    currentEstimate,
  );
  const evaluation: ShadowEvaluationWrite = {
    ...baseEvaluation(message, completedAt, spendDay),
    shadowValid,
    shadowLatencyMs: Math.max(0, completedAt - startedAt),
    providerStatus: response.status,
    failureCode: shadowValid ? null : "shadow_validator_failed",
    actualMicrousd,
    contentCaptured: false,
  };
  try {
    await store.finish(shadowValid ? "completed" : "failed", evaluation, completedAt);
  } catch {
    // Provider work is already billable and the permanent claim prevents replay.
    return "ack";
  }

  const captureSecret = deps.env.SHADOW_CONTENT_KEY;
  if (project.shadow.captureContent && captureSecret !== undefined && captureSecret.length > 0) {
    try {
      const expiresAt = completedAt + project.shadow.retentionDays * 86_400_000;
      const capture = await putEncryptedShadowCapture(
        deps.env.DATA,
        captureSecret,
        message.job_id,
        {
          schema: 1,
          request: message.request,
          shadow_completion: buffered.text,
          ...(message.primary_completion === undefined
            ? {}
            : { primary_completion: message.primary_completion }),
        },
        expiresAt,
      );
      if (capture !== null) {
        try {
          await store.attachCapture(
            message.job_id,
            capture.r2Key,
            capture.encryptionVersion,
            expiresAt,
            completedAt,
          );
        } catch {
          await deps.env.DATA.delete(capture.r2Key).catch(() => undefined);
        }
      }
    } catch {
      // Capture is optional; metadata evaluation is already durable.
    }
  }
  return "ack";
}

export async function handleShadowQueue(
  batch: MessageBatch<unknown>,
  env: AppEnv,
): Promise<void> {
  for (const message of batch.messages) {
    const disposition = await processShadowMessage(message.body, message.attempts, { env });
    if (disposition === "retry") message.retry({ delaySeconds: 30 });
    else message.ack();
  }
}

/** Detached, deterministic Stage-3 shadow Queue producer. */
import type {
  ChatCompletionRequest,
  RouterCacheStatus,
} from "@ai-smart-router/shared";
import type { AppEnv } from "../config";
import { catalogCostUsd } from "../catalog/catalog";
import type { ProjectRecord } from "../db/repositories";
import { candidateForAlias, type Candidate, type EngineInput } from "../routing/engine";
import type { RequestFeatures } from "../routing/features";
import { canonicalJson, hmacMessage, hmacSha256Hex, sha256Hex } from "../util/canonical";
import {
  SHADOW_MESSAGE_MAX_BYTES,
  SHADOW_MESSAGE_SCHEMA,
  shadowMessageBytes,
  type ShadowQueueMessage,
} from "./types";

export type ShadowEnqueueStatus =
  | "disabled"
  | "ineligible"
  | "unsampled"
  | "over_cap"
  | "oversize"
  | "enqueued"
  | "enqueue_failed";

export interface ShadowProducerInput {
  env: AppEnv;
  project: ProjectRecord;
  request: ChatCompletionRequest;
  requestId: string;
  policyVersion: string;
  engineInput: EngineInput;
  features: RequestFeatures;
  primary: Candidate;
  primaryCacheStatus: RouterCacheStatus;
  killSwitch: boolean;
  primaryCompletion?: string;
  nowMs: number;
}

export async function shadowIdentityParts(
  input: {
    project: Pick<ProjectRecord, "id" | "environment">;
    request: ChatCompletionRequest;
    requestId: string;
    policyVersion: string;
    primary: Pick<Candidate, "alias">;
  },
  shadowAlias: string,
): Promise<string[]> {
  const requestDigest = await sha256Hex(canonicalJson(input.request));
  return [
    input.project.id,
    input.project.environment,
    input.requestId,
    input.policyVersion,
    input.primary.alias,
    shadowAlias,
    requestDigest,
  ];
}

export async function deriveShadowSample(
  secret: string,
  parts: readonly string[],
): Promise<{ bucket: number; jobId: string }> {
  const sampleMac = await hmacSha256Hex(
    secret,
    hmacMessage(["shadow-sample", "v1", ...parts]),
  );
  const jobMac = await hmacSha256Hex(
    secret,
    hmacMessage(["shadow-job", "v1", ...parts]),
  );
  return {
    bucket: Number.parseInt(sampleMac.slice(0, 8), 16) % 10_000,
    jobId: jobMac.slice(0, 48),
  };
}

/** Bind Queue enqueue time into the opaque job identity without changing sampling. */
export async function deriveShadowJobId(
  secret: string,
  parts: readonly string[],
  enqueuedAt: number,
): Promise<string> {
  const mac = await hmacSha256Hex(
    secret,
    hmacMessage(["shadow-job", "v2", ...parts, String(enqueuedAt)]),
  );
  return mac.slice(0, 48);
}

/**
 * Conservative billable reservation. UTF-8 request bytes are an upper
 * bound for byte-level tokenization; fixed/message framing headroom covers
 * provider chat wrappers. The consumer injects the same bounded output cap
 * when the caller omitted one.
 */
export function conservativeShadowCostMicrousd(
  input: Pick<ShadowProducerInput, "request" | "engineInput">,
  shadow: Candidate,
): number {
  const requestBytes = new TextEncoder().encode(JSON.stringify(input.request)).byteLength;
  const inputTokenBound = requestBytes + 2_048 + input.request.messages.length * 32;
  const outputTokenBound =
    input.request.max_tokens ??
    input.request.max_completion_tokens ??
    input.engineInput.policy.approxOutputTokensDefault;
  const usd = catalogCostUsd(shadow.entry, inputTokenBound + (shadow.entry.cost.inputTokenOverhead ?? 0), outputTokenBound);
  return Math.max(0, Math.ceil(usd * 1_000_000));
}

/** Build a Queue message or a metadata-only skip decision. */
export async function buildShadowMessage(
  input: ShadowProducerInput,
): Promise<{ status: ShadowEnqueueStatus; message?: ShadowQueueMessage }> {
  const config = input.project.shadow;
  const secret = input.env.ROUTER_DERIVATION_KEY;
  if (!config.enabled || config.targetAlias === null || secret === undefined || secret.length === 0) {
    return { status: "disabled" };
  }
  if (
    input.killSwitch ||
    input.features.streaming ||
    input.features.tools ||
    input.features.riskClass === "high" ||
    input.primary.alias === config.targetAlias
  ) {
    return { status: "ineligible" };
  }
  const shadow = candidateForAlias(input.engineInput, config.targetAlias);
  if (shadow === null) return { status: "ineligible" };

  const estimatedMicrousd = conservativeShadowCostMicrousd(input, shadow);
  if (estimatedMicrousd > config.perRequestCapMicrousd) return { status: "over_cap" };

  const parts = await shadowIdentityParts(input, shadow.alias);
  const { bucket } = await deriveShadowSample(secret, parts);
  const jobId = await deriveShadowJobId(secret, parts, input.nowMs);
  if (bucket >= config.sampleBps) return { status: "unsampled" };

  const base: ShadowQueueMessage = {
    schema: SHADOW_MESSAGE_SCHEMA,
    job_id: jobId,
    request_id: input.requestId,
    project_id: input.project.id,
    environment: input.project.environment,
    policy_version: input.policyVersion,
    catalog_version: input.engineInput.catalog.version,
    primary_alias: input.primary.alias,
    shadow_alias: shadow.alias,
    task_class: input.features.taskClass,
    risk_class: input.features.riskClass,
    estimated_microusd: estimatedMicrousd,
    primary_estimated_microusd: Math.max(0, Math.ceil(input.primary.expectedCostUsd * 1_000_000)),
    primary_cache_status: input.primaryCacheStatus,
    enqueued_at: input.nowMs,
    request: input.request,
  };
  const withCapture = config.captureContent && input.primaryCompletion !== undefined
    ? { ...base, primary_completion: input.primaryCompletion }
    : base;
  if (shadowMessageBytes(withCapture) <= SHADOW_MESSAGE_MAX_BYTES) {
    return { status: "enqueued", message: withCapture };
  }
  // Capture is optional. Retry the envelope without the already-buffered
  // primary completion before declaring the request unqueueable.
  if ("primary_completion" in withCapture && shadowMessageBytes(base) <= SHADOW_MESSAGE_MAX_BYTES) {
    return { status: "enqueued", message: base };
  }
  return { status: "oversize" };
}

/** Queue send is fully observed here; callers schedule this with waitUntil. */
export async function enqueueEligibleShadow(input: ShadowProducerInput): Promise<ShadowEnqueueStatus> {
  const built = await buildShadowMessage(input);
  if (built.message === undefined) return built.status;
  try {
    await input.env.SHADOW_QUEUE.send(built.message);
    return "enqueued";
  } catch {
    return "enqueue_failed";
  }
}

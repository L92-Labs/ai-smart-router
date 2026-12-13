/** Strict Stage-3 Queue contracts and fail-closed project configuration. */
import {
  ChatCompletionRequestSchema,
  ROUTER_CACHE_STATUSES,
  type ChatCompletionRequest,
  type RouterCacheStatus,
} from "@ai-smart-router/shared";
import type { RiskClass, TaskClass } from "../routing/policy";

export const SHADOW_MESSAGE_SCHEMA = 1;
export const SHADOW_MESSAGE_MAX_BYTES = 120_000;
export const SHADOW_CAPTURE_MAX_BYTES = 4 * 1024 * 1024;
export const SHADOW_VALIDATOR_VERSION = "shadow-validator-1";

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const POLICY_VERSION_RE = /^v[1-9][0-9]{0,15}$/;
const HEX_48_RE = /^[0-9a-f]{48}$/;

export interface ShadowProjectConfig {
  enabled: boolean;
  targetAlias: string | null;
  sampleBps: number;
  perRequestCapMicrousd: number;
  dailyCapMicrousd: number;
  captureContent: boolean;
  retentionDays: number;
}

export const DISABLED_SHADOW_CONFIG: ShadowProjectConfig = {
  enabled: false,
  targetAlias: null,
  sampleBps: 0,
  perRequestCapMicrousd: 0,
  dailyCapMicrousd: 0,
  captureContent: false,
  retentionDays: 30,
};

function safeInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^[0-9]+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

/** Any invalid or incomplete database config disables shadowing. */
export function parseShadowProjectConfig(row: Record<string, unknown>): ShadowProjectConfig {
  const enabled = safeInt(row.shadow_enabled, 0, 1);
  const target = typeof row.shadow_target_alias === "string" && IDENTIFIER_RE.test(row.shadow_target_alias)
    ? row.shadow_target_alias
    : null;
  const sampleBps = safeInt(row.shadow_sample_bps, 0, 10_000);
  const perRequestCapMicrousd = safeInt(row.shadow_per_request_cap_microusd, 0, 1_000_000_000);
  const dailyCapMicrousd = safeInt(row.shadow_daily_cap_microusd, 0, 1_000_000_000_000);
  const capture = safeInt(row.shadow_capture_content, 0, 1);
  const retentionDays = safeInt(row.shadow_retention_days, 1, 365);
  if (
    enabled !== 1 ||
    target === null ||
    sampleBps === null || sampleBps === 0 ||
    perRequestCapMicrousd === null || perRequestCapMicrousd === 0 ||
    dailyCapMicrousd === null || dailyCapMicrousd === 0 ||
    capture === null ||
    retentionDays === null
  ) {
    return DISABLED_SHADOW_CONFIG;
  }
  return {
    enabled: true,
    targetAlias: target,
    sampleBps,
    perRequestCapMicrousd,
    dailyCapMicrousd,
    captureContent: capture === 1,
    retentionDays,
  };
}

const TASKS = [
  "structured-extraction",
  "classification",
  "code-generation",
  "tool-agent",
  "rag",
  "support",
  "general-generation",
  "unknown",
] as const satisfies readonly TaskClass[];

const RISKS = ["low", "medium", "high"] as const satisfies readonly RiskClass[];

export interface ShadowQueueMessage {
  schema: 1;
  job_id: string;
  request_id: string;
  project_id: string;
  environment: string;
  policy_version: string;
  catalog_version: string;
  primary_alias: string;
  shadow_alias: string;
  task_class: TaskClass;
  risk_class: RiskClass;
  estimated_microusd: number;
  primary_estimated_microusd: number;
  primary_cache_status: RouterCacheStatus;
  enqueued_at: number;
  request: ChatCompletionRequest;
  primary_completion?: string;
}

const MESSAGE_KEYS = new Set([
  "schema", "job_id", "request_id", "project_id", "environment",
  "policy_version", "catalog_version", "primary_alias", "shadow_alias",
  "task_class", "risk_class", "estimated_microusd",
  "primary_estimated_microusd",
  "primary_cache_status", "enqueued_at", "request", "primary_completion",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strict consumer-side parse; unknown fields and malformed nested requests fail. */
export function parseShadowQueueMessage(value: unknown): ShadowQueueMessage | null {
  if (!isPlainObject(value) || Object.keys(value).some((key) => !MESSAGE_KEYS.has(key))) return null;
  const request = ChatCompletionRequestSchema.safeParse(value.request);
  if (
    value.schema !== SHADOW_MESSAGE_SCHEMA ||
    typeof value.job_id !== "string" || !HEX_48_RE.test(value.job_id) ||
    typeof value.request_id !== "string" || !IDENTIFIER_RE.test(value.request_id) ||
    typeof value.project_id !== "string" || !IDENTIFIER_RE.test(value.project_id) ||
    typeof value.environment !== "string" || !IDENTIFIER_RE.test(value.environment) ||
    typeof value.policy_version !== "string" || !POLICY_VERSION_RE.test(value.policy_version) ||
    typeof value.catalog_version !== "string" || !IDENTIFIER_RE.test(value.catalog_version) ||
    typeof value.primary_alias !== "string" || !IDENTIFIER_RE.test(value.primary_alias) ||
    typeof value.shadow_alias !== "string" || !IDENTIFIER_RE.test(value.shadow_alias) ||
    typeof value.task_class !== "string" || !(TASKS as readonly string[]).includes(value.task_class) ||
    typeof value.risk_class !== "string" || !(RISKS as readonly string[]).includes(value.risk_class) ||
    typeof value.estimated_microusd !== "number" ||
      !Number.isSafeInteger(value.estimated_microusd) ||
      value.estimated_microusd < 0 || value.estimated_microusd > 1_000_000_000 ||
    typeof value.primary_estimated_microusd !== "number" ||
      !Number.isSafeInteger(value.primary_estimated_microusd) ||
      value.primary_estimated_microusd < 0 || value.primary_estimated_microusd > 1_000_000_000 ||
    typeof value.primary_cache_status !== "string" ||
      !(ROUTER_CACHE_STATUSES as readonly string[]).includes(value.primary_cache_status) ||
    typeof value.enqueued_at !== "number" || !Number.isSafeInteger(value.enqueued_at) || value.enqueued_at < 0 ||
    !request.success ||
    (value.primary_completion !== undefined &&
      (typeof value.primary_completion !== "string" || value.primary_completion.length > SHADOW_MESSAGE_MAX_BYTES))
  ) {
    return null;
  }
  return {
    schema: SHADOW_MESSAGE_SCHEMA,
    job_id: value.job_id,
    request_id: value.request_id,
    project_id: value.project_id,
    environment: value.environment,
    policy_version: value.policy_version,
    catalog_version: value.catalog_version,
    primary_alias: value.primary_alias,
    shadow_alias: value.shadow_alias,
    task_class: value.task_class as TaskClass,
    risk_class: value.risk_class as RiskClass,
    estimated_microusd: value.estimated_microusd,
    primary_estimated_microusd: value.primary_estimated_microusd,
    primary_cache_status: value.primary_cache_status as RouterCacheStatus,
    enqueued_at: value.enqueued_at,
    request: request.data,
    ...(value.primary_completion === undefined
      ? {}
      : { primary_completion: value.primary_completion }),
  };
}

export function shadowMessageBytes(message: ShadowQueueMessage): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
}

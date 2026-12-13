/**
 * Deterministic routing segments (Stage 5, ADR-0011 D2).
 *
 * The segment key is built from explicit deterministic features only:
 * task family, private local subtype, effective risk, modality, tool use, structured-output, context
 * bucket, session-depth bucket, and mode. Every component is a bounded
 * enum; unknown/missing is the explicit value "unknown". Prompt content,
 * message text, session ids, request ids, user fields, and key material
 * never enter the key. Key-space cardinality is bounded (< 2 million).
 */
import type { Mode, RiskClass, TaskClass } from "../routing/policy";
import { TASK_SUBTYPES, type RequestFeatures, type TaskSubtype } from "../routing/features";
import { hmacSha256Hex } from "../util/canonical";

export const SEGMENT_DOMAIN = "seg";
export const SEGMENT_SCHEMA = "v2";
/** Upper bound enforced by the migration CHECK (12..160 chars). */
export const SEGMENT_KEY_MAX_LENGTH = 160;
/** Bounded total key space over all component enums. */
export const SEGMENT_MAX_CARDINALITY = 8 * 20 * 4 * 1 * 3 * 3 * 8 * 6 * 4;

export type SegmentUnknown = "unknown";
export type SegmentTask = TaskClass | SegmentUnknown;
export type SegmentSubtype = TaskSubtype | SegmentUnknown;
export type SegmentRisk = RiskClass | SegmentUnknown;
export type SegmentFlag = "yes" | "no" | SegmentUnknown;
export type SegmentBucket = "0" | "1" | "2" | "3" | "4" | "5" | "6" | SegmentUnknown;
export type SegmentDepth = "0" | "1" | "2" | "3" | "4" | SegmentUnknown;
export type SegmentMode = Mode | SegmentUnknown;

export interface SegmentComponents {
  task: SegmentTask;
  subtype: SegmentSubtype;
  risk: SegmentRisk;
  modality: "text";
  tools: SegmentFlag;
  structured: SegmentFlag;
  contextBucket: SegmentBucket;
  depthBucket: SegmentDepth;
  mode: SegmentMode;
}

export const SEGMENT_UNKNOWN: SegmentUnknown = "unknown";

/** Context-token bands: <=1k, <=4k, <=16k, <=64k, <=256k, <=1M, >1M. */
export function contextBucket(tokens: number | undefined): SegmentBucket {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0) return SEGMENT_UNKNOWN;
  if (tokens <= 1_000) return "0";
  if (tokens <= 4_000) return "1";
  if (tokens <= 16_000) return "2";
  if (tokens <= 64_000) return "3";
  if (tokens <= 256_000) return "4";
  if (tokens <= 1_000_000) return "5";
  return "6";
}

/** Conversation-depth bands by message count: 1, 2-4, 5-16, 17-64, >64. */
export function depthBucket(messages: number | undefined): SegmentDepth {
  if (messages === undefined || !Number.isFinite(messages) || messages < 1) return SEGMENT_UNKNOWN;
  if (messages <= 1) return "0";
  if (messages <= 4) return "1";
  if (messages <= 16) return "2";
  if (messages <= 64) return "3";
  return "4";
}

function flag(value: boolean | undefined): SegmentFlag {
  if (value === undefined) return SEGMENT_UNKNOWN;
  return value ? "yes" : "no";
}

/** Full components from extracted deterministic features + resolved mode. */
export function segmentComponents(
  features: Pick<
    RequestFeatures,
    "modality" | "tools" | "structuredOutput" | "approxContextTokens" | "sessionDepth" | "taskClass" | "taskSubtype" | "riskClass"
  >,
  mode: Mode | undefined,
): SegmentComponents {
  return {
    task: features.taskClass ?? SEGMENT_UNKNOWN,
    subtype: features.taskSubtype ?? SEGMENT_UNKNOWN,
    risk: features.riskClass ?? SEGMENT_UNKNOWN,
    modality: features.modality === "text" ? "text" : "text",
    tools: flag(features.tools),
    structured: flag(features.structuredOutput),
    contextBucket: contextBucket(features.approxContextTokens),
    depthBucket: depthBucket(features.sessionDepth),
    mode: mode ?? SEGMENT_UNKNOWN,
  };
}

/**
 * Task-family components: everything except the task class is the explicit
 * `unknown` value. Used for evidence that stores only a task class
 * (Stage-4 experiment observations) — a coarser, still-bounded key.
 */
export function taskFamilyComponents(task: SegmentTask): SegmentComponents {
  return {
    task,
    subtype: SEGMENT_UNKNOWN,
    risk: SEGMENT_UNKNOWN,
    modality: "text",
    tools: SEGMENT_UNKNOWN,
    structured: SEGMENT_UNKNOWN,
    contextBucket: SEGMENT_UNKNOWN,
    depthBucket: SEGMENT_UNKNOWN,
    mode: SEGMENT_UNKNOWN,
  };
}

/** Canonical segment key: bounded, deterministic, content-free. */
export function segmentKey(components: SegmentComponents): string {
  return JSON.stringify([
    SEGMENT_DOMAIN,
    SEGMENT_SCHEMA,
    components.task,
    components.subtype,
    components.risk,
    components.modality,
    components.tools,
    components.structured,
    components.contextBucket,
    components.depthBucket,
    components.mode,
  ]);
}

/** Legacy v1 key for read-only fallback during v2 evidence migration. */
export function legacySegmentKey(components: SegmentComponents): string {
  return JSON.stringify([
    SEGMENT_DOMAIN,
    "v1",
    components.task,
    components.risk,
    components.modality,
    components.tools,
    components.structured,
    components.contextBucket,
    components.depthBucket,
    components.mode,
  ]);
}

const TASK_VALUES = new Set([
  "structured-extraction",
  "classification",
  "code-generation",
  "tool-agent",
  "rag",
  "support",
  "general-generation",
  "unknown",
]);
const SUBTYPE_VALUES = new Set<string>([...TASK_SUBTYPES, SEGMENT_UNKNOWN]);
const RISK_VALUES = new Set(["low", "medium", "high", "unknown"]);
const FLAG_VALUES = new Set(["yes", "no", "unknown"]);
const BUCKET_VALUES = new Set(["0", "1", "2", "3", "4", "5", "6", "unknown"]);
const DEPTH_VALUES = new Set(["0", "1", "2", "3", "4", "unknown"]);
const MODE_VALUES = new Set(["intelligence", "balance", "cost", "unknown"]);

/** Strictly validate a stored/parsed segment key; bounded and total. */
export function validateSegmentKey(key: string): SegmentComponents | null {
  if (key.length < 12 || key.length > SEGMENT_KEY_MAX_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(key) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const parts = parsed as unknown[];
  const legacy = parts.length === 10 && parts[1] === "v1";
  if (!legacy && parts.length !== 11) return null;
  const [domain, schema, task, rawSubtype, rawRisk, rawModality, rawTools, rawStructured, rawCtx, rawDepth, rawMode] = legacy
    ? [parts[0], parts[1], parts[2], SEGMENT_UNKNOWN, ...parts.slice(3)]
    : parts;
  const subtype = rawSubtype;
  const risk = rawRisk;
  const modality = rawModality;
  const tools = rawTools;
  const structured = rawStructured;
  const ctx = rawCtx;
  const depth = rawDepth;
  const mode = rawMode;
  if (domain !== SEGMENT_DOMAIN || (schema !== SEGMENT_SCHEMA && schema !== "v1")) return null;
  if (modality !== "text") return null;
  if (
    typeof task !== "string" || !TASK_VALUES.has(task) ||
    typeof subtype !== "string" || !SUBTYPE_VALUES.has(subtype) ||
    typeof risk !== "string" || !RISK_VALUES.has(risk) ||
    typeof tools !== "string" || !FLAG_VALUES.has(tools) ||
    typeof structured !== "string" || !FLAG_VALUES.has(structured) ||
    typeof ctx !== "string" || !BUCKET_VALUES.has(ctx) ||
    typeof depth !== "string" || !DEPTH_VALUES.has(depth) ||
    typeof mode !== "string" || !MODE_VALUES.has(mode)
  ) {
    return null;
  }
  return {
    task: task as SegmentTask,
    subtype: subtype as SegmentSubtype,
    risk: risk as SegmentRisk,
    modality: "text",
    tools: tools as SegmentFlag,
    structured: structured as SegmentFlag,
    contextBucket: ctx as SegmentBucket,
    depthBucket: depth as SegmentDepth,
    mode: mode as SegmentMode,
  };
}

const SEGMENT_PSEUDONYM_DOMAIN = "adaptive-segment";

/**
 * Opaque segment pseudonym for headers/telemetry: HMAC-SHA256 truncation
 * under the router derivation key (the raw key carries only enums, but the
 * pseudonym keeps the header surface uniformly opaque, ADR-0011 D2).
 */
export async function segmentPseudonym(
  derivationKey: string,
  segmentKeyValue: string,
): Promise<string> {
  const mac = await hmacSha256Hex(
    derivationKey,
    JSON.stringify([SEGMENT_PSEUDONYM_DOMAIN, SEGMENT_SCHEMA, segmentKeyValue]),
  );
  return mac.slice(0, 16);
}

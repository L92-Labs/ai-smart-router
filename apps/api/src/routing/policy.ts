/**
 * Versioned routing policy (Stage 2, ADR-0008 D2).
 *
 * A policy is one immutable JSON document. The compiled DEFAULT_POLICY is
 * the bootstrap "last accepted" policy for every project without an
 * accepted D1 row; D1 accepted rows (hash-validated) override it, and a
 * corrupted/invalid row can only ever fall back to this compiled default —
 * never to a draft.
 *
 * Every quality / latency / reliability number below is PROVISIONAL
 * operator configuration, versioned with the policy document. None of
 * them is a claim of universal best/lowest (PRD §6 non-goals); operators
 * must replace them with measured evidence before trusting mode outcomes.
 */
import type { CatalogEntry, ModelCatalog } from "../catalog/catalog";

export type Mode = "intelligence" | "balance" | "cost";
export type RiskClass = "low" | "medium" | "high";

/** Task classes recognized by policy (PRD §9). `unknown` is conservative. */
export const TASK_CLASSES = [
  "structured-extraction",
  "classification",
  "code-generation",
  "tool-agent",
  "rag",
  "support",
  "general-generation",
] as const;
export type KnownTaskClass = (typeof TASK_CLASSES)[number];
export type TaskClass = KnownTaskClass | "unknown";

export const RISK_RANK: Readonly<Record<RiskClass, number>> = { low: 0, medium: 1, high: 2 };

export type QualityByAlias = Record<string, number>;

export interface CacheRules {
  enabled: boolean;
  /** Clamped to the documented AI Gateway range (60 s – 1 month). */
  ttlSeconds: number;
  /**
   * Explicit per-category allowances. Defaults are all false: every
   * risky category skips the exact-response cache (ADR-0008 D7). Only an
   * ACCEPTED policy can relax these — never the caller.
   */
  allow: {
    personalized: boolean;
    tools: boolean;
    highRisk: boolean;
    unknownTask: boolean;
    nonDeterministic: boolean;
    streaming: boolean;
  };
}

export interface PolicyDocument {
  schema: 1;
  version: string;
  /** Bumped by operators when prompt conventions change; cache-key input. */
  promptVersion: string;
  taskDefaultRisk: Readonly<Record<TaskClass, RiskClass>>;
  /** Minimum quality per task for Cost mode (and the conservative floor). */
  qualityFloors: Readonly<Record<TaskClass, number>>;
  /** Provisional per-task quality estimate per catalog alias, in [0,1]. */
  quality: Readonly<Record<TaskClass, QualityByAlias>>;
  /** Provisional expected latency (ms) per catalog alias. */
  latencyMs: Readonly<Record<string, number>>;
  /** Provisional reliability estimate per catalog alias, in [0,1]. */
  reliability: Readonly<Record<string, number>>;
  /** Highest risk class each alias may serve. */
  riskCeiling: Readonly<Record<string, RiskClass>>;
  /** Aliases excluded by policy regardless of other rules. */
  excludedAliases: readonly string[];
  modeWeights: { wq: number; wc: number; wl: number; wr: number };
  /** Total upstream attempts per request (primary + fallbacks), 1..3. */
  fallbackMaxAttempts: number;
  /** Validator-triggered escalation attempts, 0..1. */
  validatorEscalationMax: number;
  cache: CacheRules;
  affinity: { ttlSeconds: number };
  /** Output-token estimate when the request does not specify a cap. */
  approxOutputTokensDefault: number;
}

export const POLICY_SCHEMA_VERSION = 1;
export const DEFAULT_POLICY_VERSION = "v5";
export const DEFAULT_PROMPT_VERSION = "prompt-1";

const TASKS: readonly TaskClass[] = [...TASK_CLASSES, "unknown"];

function qualityTable(values: Record<KnownTaskClass, QualityByAlias>): Record<TaskClass, QualityByAlias> {
  const out = {} as Record<TaskClass, QualityByAlias>;
  for (const task of TASKS) {
    const byTask = task === "unknown" ? values["general-generation"] : values[task];
    out[task] = { ...byTask };
  }
  // Unknown traffic is deliberately premium-biased (ADR-0008 D4): the
  // fast model's unknown-task quality is pinned low so the floor filter
  // keeps it out of unknown traffic entirely.
  out.unknown = { ...values["general-generation"], "glm-5.3-flash": 0.7 };
  // Explicit bootstrap priors, NOT measured benchmarks. Cheap tiers mirror
  // Flash; middle tiers mirror Sol; frontier tiers lead within their family.
  for (const task of TASKS) {
    const q = out[task];
    q["gpt-6-luna"] = q["glm-5.3-flash"]!;
    q["claude-haiku-4.5"] = q["glm-5.3-flash"]!;
    q["gpt-6.1-terra"] = q["gpt-6.2-sol-medium"] - 0.01;
    q["claude-sonnet-5"] = q["gpt-6.2-sol-medium"]!;
    q["claude-opus-5.5"] = q["gpt-6.2-sol-max"]!;
    q["gpt-6.2-astra"] = 0.995;
    q["claude-fable-5.1"] = 0.995;
  }
  return out;
}

/**
 * The compiled default policy for catalog-6 (ADR-0024). Quality, latency,
 * and reliability values are explicit bootstrap ordering priors, not
 * observed benchmark data. Stages 3–5 remain the evidence authority.
 */
// ADR-0039: mistral platform quality/latency/reliability entries are
// provisional until live production telemetry re-measures them; quality
// mirrors the closest comparable band per task class. Risk classes are
// bounded low/medium until measured.
export const DEFAULT_POLICY: PolicyDocument = {
  schema: POLICY_SCHEMA_VERSION,
  version: DEFAULT_POLICY_VERSION,
  promptVersion: DEFAULT_PROMPT_VERSION,
  taskDefaultRisk: {
    "structured-extraction": "low",
    classification: "low",
    "code-generation": "medium",
    "tool-agent": "medium",
    rag: "medium",
    support: "medium",
    "general-generation": "low",
    unknown: "high",
  },
  qualityFloors: {
    "structured-extraction": 0.85,
    classification: 0.8,
    "code-generation": 0.9,
    "tool-agent": 0.85,
    rag: 0.8,
    support: 0.75,
    "general-generation": 0.5,
    unknown: 0.85,
  },
  quality: qualityTable({
    "structured-extraction": {
        "mistral-large-4": 0.88,
        "mistral-small-4": 0.74,
        "codestral-25.08": 0.7,
        "ministral-3-14b": 0.52,
        "ministral-3-8b": 0.48,
        "ministral-3-3b": 0.44,
      "glm-5.3": 0.91,
      "glm-5.3-flash": 0.8,
      "claude-fable-5": 0.95,
      "gpt-6.2-sol-medium": 0.94,
      "gpt-6.2-sol-high": 0.96,
      "gpt-6.2-sol-max": 0.98,
      "gpt-6.2-sol-ultra": 0.99,
    },
    classification: {
        "mistral-large-4": 0.86,
        "mistral-small-4": 0.72,
        "codestral-25.08": 0.7,
        "ministral-3-14b": 0.5,
        "ministral-3-8b": 0.46,
        "ministral-3-3b": 0.42,
      "glm-5.3": 0.9,
      "glm-5.3-flash": 0.86,
      "claude-fable-5": 0.94,
      "gpt-6.2-sol-medium": 0.93,
      "gpt-6.2-sol-high": 0.95,
      "gpt-6.2-sol-max": 0.97,
      "gpt-6.2-sol-ultra": 0.98,
    },
    "code-generation": {
        "mistral-large-4": 0.9,
        "mistral-small-4": 0.68,
        "codestral-25.08": 0.94,
        "ministral-3-14b": 0.54,
        "ministral-3-8b": 0.5,
        "ministral-3-3b": 0.46,
      "glm-5.3": 0.94,
      "glm-5.3-flash": 0.72,
      "claude-fable-5": 0.99,
      "gpt-6.2-sol-medium": 0.95,
      "gpt-6.2-sol-high": 0.97,
      "gpt-6.2-sol-max": 0.985,
      "gpt-6.2-sol-ultra": 0.99,
    },
    "tool-agent": {
        "mistral-large-4": 0.86,
        "mistral-small-4": 0.66,
        "codestral-25.08": 0.8,
        "ministral-3-14b": 0.52,
        "ministral-3-8b": 0.48,
        "ministral-3-3b": 0.44,
      "glm-5.3": 0.93,
      "glm-5.3-flash": 0.78,
      "claude-fable-5": 0.99,
      "gpt-6.2-sol-medium": 0.95,
      "gpt-6.2-sol-high": 0.97,
      "gpt-6.2-sol-max": 0.985,
      "gpt-6.2-sol-ultra": 0.99,
    },
    rag: {
        "mistral-large-4": 0.85,
        "mistral-small-4": 0.68,
        "codestral-25.08": 0.72,
        "ministral-3-14b": 0.52,
        "ministral-3-8b": 0.48,
        "ministral-3-3b": 0.44,
      "glm-5.3": 0.92,
      "glm-5.3-flash": 0.78,
      "claude-fable-5": 0.97,
      "gpt-6.2-sol-medium": 0.95,
      "gpt-6.2-sol-high": 0.97,
      "gpt-6.2-sol-max": 0.985,
      "gpt-6.2-sol-ultra": 0.99,
    },
    support: {
        "mistral-large-4": 0.84,
        "mistral-small-4": 0.7,
        "codestral-25.08": 0.68,
        "ministral-3-14b": 0.5,
        "ministral-3-8b": 0.46,
        "ministral-3-3b": 0.42,
      "glm-5.3": 0.9,
      "glm-5.3-flash": 0.82,
      "claude-fable-5": 0.96,
      "gpt-6.2-sol-medium": 0.93,
      "gpt-6.2-sol-high": 0.95,
      "gpt-6.2-sol-max": 0.97,
      "gpt-6.2-sol-ultra": 0.98,
    },
    "general-generation": {
        "mistral-large-4": 0.88,
        "mistral-small-4": 0.72,
        "codestral-25.08": 0.7,
        "ministral-3-14b": 0.52,
        "ministral-3-8b": 0.48,
        "ministral-3-3b": 0.44,
      "glm-5.3": 0.92,
      "glm-5.3-flash": 0.8,
      "claude-fable-5": 0.98,
      "gpt-6.2-sol-medium": 0.95,
      "gpt-6.2-sol-high": 0.97,
      "gpt-6.2-sol-max": 0.985,
      "gpt-6.2-sol-ultra": 0.99,
    },
  }),
  latencyMs: {
    "mistral-large-4": 2200,
    "mistral-small-4": 1000,
    "codestral-25.08": 1400,
    "ministral-3-14b": 900,
    "ministral-3-8b": 800,
    "ministral-3-3b": 700,

    "gpt-6-luna": 900,
    "gpt-6.1-terra": 2000,
    "gpt-6.2-astra": 6000,
    "claude-haiku-4.5": 900,
    "claude-sonnet-5": 2400,
    "claude-opus-5.5": 4000,
    "claude-fable-5.1": 5000,
    "glm-5.3": 2400,
    "glm-5.3-flash": 900,
    "claude-fable-5": 5000,
    "gpt-6.2-sol-medium": 2600,
    "gpt-6.2-sol-high": 4200,
    "gpt-6.2-sol-max": 7000,
    "gpt-6.2-sol-ultra": 12_000,
  },
  reliability: {
    "mistral-large-4": 0.98,
    "mistral-small-4": 0.97,
    "codestral-25.08": 0.97,
    "ministral-3-14b": 0.96,
    "ministral-3-8b": 0.95,
    "ministral-3-3b": 0.95,

    "gpt-6-luna": 0.97,
    "gpt-6.1-terra": 0.98,
    "gpt-6.2-astra": 0.98,
    "claude-haiku-4.5": 0.97,
    "claude-sonnet-5": 0.98,
    "claude-opus-5.5": 0.98,
    "claude-fable-5.1": 0.98,
    "glm-5.3": 0.98,
    "glm-5.3-flash": 0.97,
    "claude-fable-5": 0.98,
    "gpt-6.2-sol-medium": 0.98,
    "gpt-6.2-sol-high": 0.98,
    "gpt-6.2-sol-max": 0.98,
    "gpt-6.2-sol-ultra": 0.98,
  },
  riskCeiling: {
    "mistral-large-4": "medium",
    "mistral-small-4": "medium",
    "codestral-25.08": "medium",
    "ministral-3-14b": "low",
    "ministral-3-8b": "low",
    "ministral-3-3b": "low",
    "gpt-6-luna": "medium",
    "gpt-6.1-terra": "high",
    "gpt-6.2-astra": "high",
    "claude-haiku-4.5": "medium",
    "claude-sonnet-5": "high",
    "claude-opus-5.5": "high",
    "claude-fable-5.1": "high",
    "glm-5.3": "high",
    "glm-5.3-flash": "medium",
    "claude-fable-5": "high",
    "gpt-6.2-sol-medium": "high",
    "gpt-6.2-sol-high": "high",
    "gpt-6.2-sol-max": "high",
    "gpt-6.2-sol-ultra": "high",
  },
  excludedAliases: [],
  modeWeights: { wq: 1, wc: 0.4, wl: 0.15, wr: 0.5 },
  fallbackMaxAttempts: 3,
  validatorEscalationMax: 1,
  cache: {
    enabled: true,
    ttlSeconds: 300,
    allow: {
      personalized: false,
      tools: false,
      highRisk: false,
      unknownTask: false,
      nonDeterministic: false,
      streaming: false,
    },
  },
  affinity: { ttlSeconds: 1800 },
  approxOutputTokensDefault: 1024,
};

/** Documented AI Gateway cache TTL bounds (60 s through one month). */
export const AIG_CACHE_TTL_MIN_SECONDS = 60;
export const AIG_CACHE_TTL_MAX_SECONDS = 2_592_000;
export const AFFINITY_TTL_MIN_SECONDS = 60;
export const AFFINITY_TTL_MAX_SECONDS = 86_400;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberIn(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return clamp(value, min, max);
}

function riskIn(value: unknown): RiskClass | null {
  return value === "low" || value === "medium" || value === "high" ? value : null;
}

function aliasNumberMap(
  value: unknown,
  min: number,
  max: number,
): Record<string, number> | null {
  if (!isPlainObject(value)) return null;
  const out: Record<string, number> = {};
  for (const [alias, q] of Object.entries(value)) {
    if (typeof q !== "number" || !Number.isFinite(q)) return null;
    out[alias] = clamp(q, min, max);
  }
  return out;
}

/** Quality/reliability estimates live in [0,1]. */
function unitIntervalMap(value: unknown): Record<string, number> | null {
  return aliasNumberMap(value, 0, 1);
}

/** Latency estimates live in [1ms, 10min] — clamped, never 0/Infinity. */
function latencyMap(value: unknown): Record<string, number> | null {
  return aliasNumberMap(value, 1, 600_000);
}

/**
 * Validate a loaded policy document (D1 row or KV snapshot) against the
 * Stage-2 shape. Returns a normalized document, or null when the document
 * is structurally invalid — callers then fall back to the compiled
 * default (ADR-0008 D2). Fields are clamped to safe bounds; the policy
 * version must parse as `v<seq>`.
 */
export function validatePolicyDocument(doc: unknown): PolicyDocument | null {
  if (!isPlainObject(doc)) return null;
  if (doc.schema !== POLICY_SCHEMA_VERSION) return null;
  if (typeof doc.version !== "string" || !/^v[0-9]+$/.test(doc.version)) return null;
  if (typeof doc.promptVersion !== "string" || doc.promptVersion.length === 0 || doc.promptVersion.length > 64) {
    return null;
  }
  if (!isPlainObject(doc.taskDefaultRisk) || !isPlainObject(doc.qualityFloors) || !isPlainObject(doc.quality)) {
    return null;
  }
  const taskDefaultRisk = {} as Record<TaskClass, RiskClass>;
  const qualityFloors = {} as Record<TaskClass, number>;
  const quality = {} as Record<TaskClass, QualityByAlias>;
  for (const task of TASKS) {
    const risk = riskIn(doc.taskDefaultRisk[task]);
    const floor = numberIn(doc.qualityFloors[task], 0, 1);
    const byAlias = unitIntervalMap(doc.quality[task]);
    if (risk === null || floor === null || byAlias === null) return null;
    taskDefaultRisk[task] = risk;
    qualityFloors[task] = floor;
    quality[task] = byAlias;
  }
  const latencyMs = latencyMap(doc.latencyMs);
  const reliability = unitIntervalMap(doc.reliability);
  if (latencyMs === null || reliability === null) return null;
  if (!isPlainObject(doc.riskCeiling)) return null;
  const riskCeiling: Record<string, RiskClass> = {};
  for (const [alias, risk] of Object.entries(doc.riskCeiling)) {
    const parsed = riskIn(risk);
    if (parsed === null) return null;
    riskCeiling[alias] = parsed;
  }
  if (!Array.isArray(doc.excludedAliases) || doc.excludedAliases.some((a) => typeof a !== "string")) {
    return null;
  }
  const weights = doc.modeWeights;
  if (!isPlainObject(weights)) return null;
  const wq = numberIn(weights.wq, 0, 10);
  const wc = numberIn(weights.wc, 0, 10);
  const wl = numberIn(weights.wl, 0, 10);
  const wr = numberIn(weights.wr, 0, 10);
  if (wq === null || wc === null || wl === null || wr === null) return null;
  const fallbackMaxAttempts = numberIn(doc.fallbackMaxAttempts, 1, 3);
  const validatorEscalationMax = numberIn(doc.validatorEscalationMax, 0, 1);
  if (fallbackMaxAttempts === null || validatorEscalationMax === null) return null;
  const cache = doc.cache;
  if (!isPlainObject(cache) || !isPlainObject(cache.allow)) return null;
  const ttl = numberIn(cache.ttlSeconds, AIG_CACHE_TTL_MIN_SECONDS, AIG_CACHE_TTL_MAX_SECONDS);
  if (typeof cache.enabled !== "boolean" || ttl === null) return null;
  const allowSrc = cache.allow;
  const personalized = allowSrc.personalized;
  const tools = allowSrc.tools;
  const highRisk = allowSrc.highRisk;
  const unknownTask = allowSrc.unknownTask;
  const nonDeterministic = allowSrc.nonDeterministic;
  const streaming = allowSrc.streaming;
  if (
    typeof personalized !== "boolean" ||
    typeof tools !== "boolean" ||
    typeof highRisk !== "boolean" ||
    typeof unknownTask !== "boolean" ||
    typeof nonDeterministic !== "boolean" ||
    typeof streaming !== "boolean"
  ) {
    return null;
  }
  const allow = {
    personalized,
    tools,
    highRisk,
    unknownTask,
    nonDeterministic,
    streaming,
  };
  const affinity = doc.affinity;
  const affinityTtl = isPlainObject(affinity)
    ? numberIn(affinity.ttlSeconds, AFFINITY_TTL_MIN_SECONDS, AFFINITY_TTL_MAX_SECONDS)
    : null;
  if (affinityTtl === null) return null;
  const approxOut = numberIn(doc.approxOutputTokensDefault, 1, 1_000_000);
  if (approxOut === null) return null;

  return {
    schema: POLICY_SCHEMA_VERSION,
    version: doc.version,
    promptVersion: doc.promptVersion,
    taskDefaultRisk,
    qualityFloors,
    quality,
    latencyMs,
    reliability,
    riskCeiling,
    excludedAliases: doc.excludedAliases as string[],
    modeWeights: { wq, wc, wl, wr },
    fallbackMaxAttempts: Math.round(fallbackMaxAttempts),
    validatorEscalationMax: Math.round(validatorEscalationMax),
    cache: {
      enabled: cache.enabled,
      ttlSeconds: Math.round(ttl),
      allow,
    },
    affinity: { ttlSeconds: Math.round(affinityTtl) },
    approxOutputTokensDefault: Math.round(approxOut),
  };
}

/** Resolve a task string against the policy; unknown/missing → "unknown". */
export function resolveTaskClass(task: string | undefined): TaskClass {
  if (task === undefined) return "unknown";
  return (TASK_CLASSES as readonly string[]).includes(task) ? (task as KnownTaskClass) : "unknown";
}

/**
 * Effective risk: the MAXIMUM of caller-supplied risk and the policy's
 * task default. Caller metadata can only raise risk, never relax it
 * (ADR-0008 D1).
 */
export function effectiveRisk(
  task: TaskClass,
  callerRisk: RiskClass | undefined,
  policy: PolicyDocument,
): RiskClass {
  const taskRisk = policy.taskDefaultRisk[task];
  if (callerRisk === undefined) return taskRisk;
  return RISK_RANK[callerRisk] > RISK_RANK[taskRisk] ? callerRisk : taskRisk;
}

/** Provisional quality estimate for a candidate under a task class. */
export function qualityFor(
  task: TaskClass,
  alias: string,
  policy: PolicyDocument,
): number | null {
  const byAlias = policy.quality[task];
  const q = byAlias?.[alias];
  return typeof q === "number" ? q : null;
}

/** Mode for an `auto:*` selector; null for anything else. */
export function modeForSelector(model: string, requestedMode?: Mode): Mode | null {
  if (model === "auto") return requestedMode ?? "balance";
  if (model === "auto:intelligence") return "intelligence";
  if (model === "auto:balance") return "balance";
  if (model === "auto:cost") return "cost";
  return null;
}

/** Convenience: catalog entries the policy knows numbers for. */
export function policyAwareEntries(catalog: ModelCatalog): readonly CatalogEntry[] {
  return catalog.enabledEntries().filter((entry) => policyKnowsAlias(entry.alias));
}

function policyKnowsAlias(alias: string): boolean {
  return (
    alias in DEFAULT_POLICY.latencyMs &&
    alias in DEFAULT_POLICY.reliability &&
    alias in DEFAULT_POLICY.riskCeiling
  );
}

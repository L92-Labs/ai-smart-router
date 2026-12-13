/**
 * Router API contract: strict request schemas, stable error codes, and
 * safe response header names. Shared by the Hono Worker (validation and
 * serialization) and any future consumers. Unknown fields are rejected
 * everywhere so callers can never smuggle provider routing, cache keys,
 * or policy controls past the gateway.
 */
import { z } from "zod";

/** Router metadata accepted inside chat request bodies. */
/** Named model combinations. These are subsets, never authorization grants. */
export const MODEL_POOLS = {
  glm: { label: "GLM", baseline: "glm-5.3", aliases: ["glm-5.3-flash", "glm-5.3"] },
  openai: { label: "OpenAI", baseline: "gpt-6.2-sol-medium", aliases: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol-medium", "gpt-6.2-sol-high", "gpt-6.2-sol-max", "gpt-6.2-sol-ultra", "gpt-6.2-astra"] },
  anthropic: { label: "Anthropic", baseline: "claude-sonnet-5", aliases: ["claude-haiku-4.5", "claude-sonnet-5", "claude-opus-5.5", "claude-fable-5.1"] },
  mistral: { label: "Mistral", baseline: "mistral-small-4", aliases: ["mistral-large-4", "mistral-small-4", "codestral-25.08", "ministral-3-14b", "ministral-3-8b", "ministral-3-3b"] },
} as const;
export type ModelPool = "all" | keyof typeof MODEL_POOLS;

export const RouterMetaSchema = z.strictObject({
  pool: z.enum(["all", "glm", "openai", "anthropic", "mistral"]).optional(),
  /** Named routing profile (scenario) to apply; unknown ids fail validation. */
  profile: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  /** Optional posture when `model` is the portable `auto` alias. */
  mode: z.enum(["intelligence", "balance", "cost"]).optional(),
  task: z.string().min(1).max(64).optional(),
  risk: z.enum(["low", "medium", "high"]).optional(),
  /** Caller hint for auto-routing. High-risk/tool traffic remains conservative. */
  complexity: z.enum(["auto", "simple", "standard", "complex"]).optional(),
  /** Per-request floor. The effective floor can only tighten project policy. */
  quality_floor: z.number().min(0).max(1).finite().optional(),
  /** Hard expected-cost ceiling across eligible model candidates. */
  max_cost_microusd: z.number().int().nonnegative().max(1_000_000_000).optional(),
  session_id: z.string().min(1).max(128).optional(),
  cache: z.enum(["auto", "skip"]).optional(),
  deadline_ms: z.number().int().positive().max(600_000).optional(),
});

export type RouterMeta = z.infer<typeof RouterMetaSchema>;

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ALLOWED_SCHEMA_KEYS = new Set([
  "type",
  "properties",
  "required",
  "enum",
  "items",
  "additionalProperties",
]);

export const JSON_SCHEMA_MAX_DEPTH = 8;
export const JSON_SCHEMA_MAX_NODES = 256;
export const JSON_SCHEMA_MAX_PROPERTIES = 64;
export const JSON_SCHEMA_MAX_STRING = 4096;
export const JSON_SCHEMA_MAX_ENUM = 64;
/** Serialized-size cap for forwarded tool parameter schemas. */
export const TOOL_PARAMETERS_MAX_BYTES = 131_072;
/**
 * Depth bound for forwarded tool parameter schemas. Real coding-agent
 * tool schemas nest deeper than response_format's bound (e.g. an
 * options-array-of-objects question tool reaches depth 10), while the
 * node-count cap still bounds total work.
 */
export const TOOL_PARAMETERS_MAX_DEPTH = 16;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSchemaPrimitive(value: unknown): value is string | number | boolean | null {
  if (value === null) return true;
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "string" || typeof value === "boolean";
}

function validateJsonSchemaSubsetBounded(input: unknown): input is JsonSchemaSubset {
  if (!isPlainObject(input)) return false;

  const stack: Array<{ node: Record<string, unknown>; depth: number }> = [{ node: input, depth: 1 }];
  let visited = 0;

  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined) break;
    const { node, depth } = next;

    visited += 1;
    if (visited > JSON_SCHEMA_MAX_NODES) return false;
    if (depth > JSON_SCHEMA_MAX_DEPTH) return false;

    for (const key of Object.keys(node)) {
      if (!ALLOWED_SCHEMA_KEYS.has(key)) return false;
    }

    const type = node.type;
    if (
      type !== undefined &&
      type !== "object" &&
      type !== "array" &&
      type !== "string" &&
      type !== "number" &&
      type !== "boolean" &&
      type !== "null"
    ) {
      return false;
    }

    const properties = node.properties;
    if (properties !== undefined) {
      if (!isPlainObject(properties)) return false;
      const keys = Object.keys(properties);
      if (keys.length > JSON_SCHEMA_MAX_PROPERTIES) return false;
      for (const prop of keys) {
        if (prop.length < 1 || prop.length > 128) return false;
        const child = properties[prop];
        if (!isPlainObject(child)) return false;
        stack.push({ node: child, depth: depth + 1 });
      }
    }

    const required = node.required;
    if (required !== undefined) {
      if (!Array.isArray(required) || required.length > JSON_SCHEMA_MAX_PROPERTIES) return false;
      for (const key of required) {
        if (typeof key !== "string" || key.length < 1 || key.length > 128) return false;
      }
    }

    const values = node.enum;
    if (values !== undefined) {
      if (!Array.isArray(values) || values.length > JSON_SCHEMA_MAX_ENUM) return false;
      for (const value of values) {
        if (!isSchemaPrimitive(value)) return false;
        if (typeof value === "string" && value.length > JSON_SCHEMA_MAX_STRING) return false;
      }
    }

    const items = node.items;
    if (items !== undefined) {
      if (!isPlainObject(items)) return false;
      stack.push({ node: items, depth: depth + 1 });
    }

    const additional = node.additionalProperties;
    if (additional !== undefined && typeof additional !== "boolean") return false;
  }

  return true;
}

/**
 * UTF-8 byte length of a `JSON.stringify` output string. The serialized
 * form never contains raw lone surrogates (well-formed stringify escapes
 * them), and paired astral units over-count (6 vs 4) — the safe
 * direction for a size cap. Avoids TextEncoder so the shared package
 * stays dependency-free of DOM/worker lib types.
 */
function utf8ByteLength(serialized: string): number {
  let bytes = 0;
  for (let i = 0; i < serialized.length; i += 1) {
    const code = serialized.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
  }
  return bytes;
}

/**
 * Tool parameter schemas are forwarded and enforced by upstreams — the
 * router never validates tool inputs itself, so unlike the
 * response_format bounded subset (ADR-0008 D8) arbitrary JSON-Schema
 * keywords pass through. Only structural size bounds apply: depth,
 * node count, and total serialized size measured in UTF-8 bytes
 * (`.length` under-counts multi-byte content by up to 3x).
 */
export function validateToolParametersBounded(input: unknown): boolean {
  if (!isPlainObject(input)) return false;
  let serialized: string;
  try {
    serialized = JSON.stringify(input) ?? "";
  } catch {
    return false;
  }
  // UTF-8 bytes are never fewer than UTF-16 code units, so this also
  // short-circuits oversize ASCII payloads before the walk.
  if (serialized.length > TOOL_PARAMETERS_MAX_BYTES) return false;
  if (utf8ByteLength(serialized) > TOOL_PARAMETERS_MAX_BYTES) return false;

  // Exact preservation of the previous acceptance set: only plain
  // schema objects count against the node bound — the old bounded-subset
  // validator never counted arrays (`required`, `enum` values) or the
  // `properties` keyword containers; it counted only the schemas those
  // containers hold. Counting containers regressed previously accepted
  // schemas — Codex reviews, 2026-11-08.
  const stack: Array<{ node: unknown; depth: number; counted: boolean }> = [
    { node: input, depth: 1, counted: true },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined) break;
    const { node, depth, counted } = next;
    if (counted) {
      visited += 1;
      if (visited > JSON_SCHEMA_MAX_NODES) return false;
    }
    if (depth > TOOL_PARAMETERS_MAX_DEPTH) return false;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (Array.isArray(child)) stack.push({ node: child, depth: depth + 1, counted: false });
        else if (isPlainObject(child)) stack.push({ node: child, depth: depth + 1, counted: true });
      }
    } else if (isPlainObject(node)) {
      for (const [key, child] of Object.entries(node)) {
        if (Array.isArray(child)) stack.push({ node: child, depth: depth + 1, counted: false });
        else if (isPlainObject(child)) {
          // The `properties` map is a keyword container, not a schema
          // node — the previous accounting counted only the schemas it
          // holds (and, likewise, never counted arrays). Counting them
          // regressed previously accepted schemas — Codex reviews,
          // 2026-11-08.
          stack.push({ node: child, depth: depth + 1, counted: key !== "properties" });
        }
      }
    }
  }
  return true;
}

const ToolFunctionSchema = z.strictObject({
  name: z.string().regex(TOOL_NAME_RE),
  // Coding agents (OpenCode, Vercel AI SDK) send long tool descriptions
  // and OpenAI's structured-tools flag; both forward verbatim.
  description: z.string().min(1).max(8_192).optional(),
  strict: z.boolean().optional(),
  parameters: z
    .unknown()
    .check((ctx) => {
      if (!validateToolParametersBounded(ctx.value)) {
        ctx.issues.push({
          code: "custom",
          input: ctx.value,
          message: "tool.parameters must be a JSON object within structural limits",
        });
      }
    })
    .optional(),
});

const ToolSchema = z.strictObject({
  type: z.literal("function"),
  function: ToolFunctionSchema,
});

const ToolChoiceSchema = z.union([
  z.literal("auto"),
  z.literal("none"),
  z.literal("required"),
  z.strictObject({
    type: z.literal("function"),
    function: z.strictObject({ name: z.string().regex(TOOL_NAME_RE) }),
  }),
]);

const ToolCallSchema = z.strictObject({
  id: z.string().min(1).max(128),
  type: z.literal("function"),
  function: z.strictObject({
    name: z.string().regex(TOOL_NAME_RE),
    arguments: z.string().max(200_000),
  }),
  // OpenAI / OpenRouter stream and non-stream tool_calls include an
  // `index` that coding agents echo in tool-loop history. Accepted and
  // stripped before forwarding (ADR-0044).
  index: z.number().int().nonnegative().optional(),
});

/**
 * Chat messages accepted by the gateway contract. Content is text-only;
 * multimodal parts are rejected. Stage 2 accepts bounded tool-call
 * surface (`tools`, `tool_choice`, assistant `tool_calls`, and `tool`
 * role messages).
 */
const SystemMessageSchema = z.strictObject({
  role: z.literal("system"),
  content: z.string().min(1).max(1_000_000),
});

const UserMessageSchema = z.strictObject({
  role: z.literal("user"),
  content: z.string().min(1).max(1_000_000),
});

const AssistantMessageSchema = z
  .strictObject({
    role: z.literal("assistant"),
    content: z.union([z.string().max(1_000_000), z.null()]).optional(),
    // Coding agents echo the streamed `reasoning_content` back in
    // tool-loop history (GLM-family streams it). Accepted here, then
    // stripped before forwarding — reasoning never re-enters requests.
    reasoning_content: z.string().max(1_000_000).optional(),
    // OpenAI / OpenRouter assistant payloads (esp. GPT-6.x Sol with
    // reasoning) also echo `reasoning`, `reasoning_details`, `refusal`,
    // and `annotations`. Nulls / encrypted detail blobs are common;
    // accept and strip (ADR-0044).
    reasoning: z
      .union([
        z.string().max(1_000_000),
        z.record(z.string(), z.unknown()),
        z.array(z.unknown()).max(64),
        z.null(),
      ])
      .optional(),
    reasoning_details: z.array(z.unknown()).max(64).optional(),
    refusal: z.union([z.string().max(1_000_000), z.null()]).optional(),
    annotations: z.array(z.unknown()).max(64).optional(),
    tool_calls: z.array(ToolCallSchema).min(1).max(32).optional(),
  })
  .check((ctx) => {
    if (ctx.value.content === undefined && ctx.value.tool_calls === undefined) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["content"],
        message: "assistant message must include content or tool_calls",
      });
    }
  });

const ToolMessageSchema = z.strictObject({
  role: z.literal("tool"),
  tool_call_id: z.string().min(1).max(128),
  // OpenAI-compatible clients often echo the function name alongside
  // tool_call_id; accept and forward (harmless on OpenAI-shaped lanes).
  name: z.string().regex(TOOL_NAME_RE).optional(),
  content: z.string().min(1).max(1_000_000),
});

export const ChatMessageSchema = z.discriminatedUnion("role", [
  SystemMessageSchema,
  UserMessageSchema,
  AssistantMessageSchema,
  ToolMessageSchema,
]);

/**
 * Structured-output request (Stage 2, ADR-0008 D8). `json_object` asks for
 * any valid JSON object; `json_schema` carries a bounded JSON-Schema subset
 * the router validates deterministically after the completion returns.
 * Only the keywords the deterministic validator implements are accepted —
 * anything richer is rejected at the boundary rather than silently
 * ignored.
 */
export const RESPONSE_FORMAT_TYPES = ["json_object", "json_schema"] as const;
export type ResponseFormatType = (typeof RESPONSE_FORMAT_TYPES)[number];

/** Bounded JSON-Schema subset accepted for deterministic validation. */
export const JsonSchemaSubsetSchema: z.ZodType<JsonSchemaSubset> = z.unknown().check((ctx) => {
  if (!validateJsonSchemaSubsetBounded(ctx.value)) {
    ctx.issues.push({
      code: "custom",
      input: ctx.value,
      message: "json_schema must be a bounded supported subset",
    });
  }
}) as z.ZodType<JsonSchemaSubset>;

export interface JsonSchemaSubset {
  type?: "object" | "array" | "string" | "number" | "boolean" | "null";
  properties?: Record<string, JsonSchemaSubset>;
  required?: string[];
  enum?: Array<string | number | boolean | null>;
  items?: JsonSchemaSubset;
  additionalProperties?: boolean;
}

export const ResponseFormatSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("json_object") }),
  z.strictObject({
    type: z.literal("json_schema"),
    json_schema: z.strictObject({
      name: z.string().min(1).max(64).optional(),
      strict: z.literal(true).optional(),
      schema: JsonSchemaSubsetSchema,
    }),
  }),
]);

export type ResponseFormat = z.infer<typeof ResponseFormatSchema>;

export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/**
 * POST /v1/chat/completions request. A curated allowlist of standard
  * OpenAI-compatible fields; everything else is rejected with
  * `router_validation_failed`.
 * The `router` object is consumed by the gateway and never forwarded.
 *
 * `max_tokens` and `max_completion_tokens` are mutually exclusive:
 * supplying both is ambiguous (providers disagree on which wins), which
 * would let the unchecked field bypass the catalog output ceiling. Both
 * are rejected at the schema boundary.
 */
export const ChatCompletionRequestSchema = z
  .strictObject({
  model: z.string().min(1).max(200),
  messages: z.array(ChatMessageSchema).min(1).max(512),
  stream: z.boolean().optional(),
  // OpenAI's include_usage convention. Coding agents (e.g. Vercel AI
  // SDK clients) send this on every streaming call. Honored on
  // OpenAI-compatible lanes; the Anthropic lane strips it — its SSE
  // translation always emits the usage chunk itself.
  stream_options: z
    .strictObject({ include_usage: z.boolean().optional() })
    .optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().max(1_000_000).optional(),
  max_completion_tokens: z.number().int().positive().max(1_000_000).optional(),
  // Stage 1 has no spend accounting for multiple completions; only n=1
  // is accepted until token/usage accounting lands (PRD §12 abuse
  // controls). Anything else fails strict validation.
  n: z.literal(1).optional(),
  stop: z
    .union([z.string().min(1).max(64), z.array(z.string().min(1).max(64)).min(1).max(4)])
    .optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  seed: z.number().int().optional(),
  user: z.string().min(1).max(128).optional(),
  tools: z.array(ToolSchema).min(1).max(32).optional(),
  tool_choice: ToolChoiceSchema.optional(),
  // Reasoning controls OpenAI-compatible callers attach (native
  // `reasoning_effort`, OpenRouter-style `reasoning.effort`). Accepted
  // for surface compatibility and consumed at the boundary: the
  // catalog's per-alias reasoning preset stays the only effort
  // authority, so aliases remain reproducible and budgetable. Never
  // forwarded — buildForwardBody re-derives the lane-native control
  // from the preset.
  reasoning_effort: z.string().max(64).optional(),
  reasoning: z.record(z.string(), z.unknown()).optional(),
  response_format: ResponseFormatSchema.optional(),
  router: RouterMetaSchema.optional(),
})
  .check((ctx) => {
    if (ctx.value.router?.mode !== undefined && ctx.value.model !== "auto") {
      ctx.issues.push({
        code: "custom",
        input: ctx.value.router.mode,
        path: ["router", "mode"],
        message: "router.mode is only valid when model is auto",
      });
    }
    if (ctx.value.max_tokens !== undefined && ctx.value.max_completion_tokens !== undefined) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["max_tokens"],
        message: "supply either max_tokens or max_completion_tokens, not both",
      });
    }
    const tools = ctx.value.tools;
    const choice = ctx.value.tool_choice;
    if (choice !== undefined && tools === undefined) {
      ctx.issues.push({
        code: "custom",
        input: choice,
        path: ["tool_choice"],
        message: "tool_choice requires tools",
      });
    }
    if (tools !== undefined) {
      const names = tools.map((tool) => tool.function.name);
      if (new Set(names).size !== names.length) {
        ctx.issues.push({
          code: "custom",
          input: tools,
          path: ["tools"],
          message: "tool function names must be unique",
        });
      }
      if (typeof choice === "object" && choice !== null) {
        const selected = choice.function.name;
        if (!names.includes(selected)) {
          ctx.issues.push({
            code: "custom",
            input: choice,
            path: ["tool_choice", "function", "name"],
            message: "named tool_choice must reference a declared tool",
          });
        }
      }
    }
  });

export type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;

const ResponsesInputMessageSchema = z.strictObject({
  role: z.enum(["developer", "system", "user", "assistant"]),
  content: z.string().min(1).max(1_000_000),
});

const ResponsesFunctionToolSchema = z.strictObject({
  type: z.literal("function"),
  name: z.string().regex(TOOL_NAME_RE),
  description: z.string().max(8_192).optional(),
  parameters: JsonSchemaSubsetSchema.optional(),
  strict: z.boolean().optional(),
});

const ResponsesToolChoiceSchema = z.union([
  z.enum(["none", "auto", "required"]),
  z.strictObject({ type: z.literal("function"), name: z.string().regex(TOOL_NAME_RE) }),
]);

const ResponsesTextSchema = z.strictObject({
  format: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("text") }),
    z.strictObject({ type: z.literal("json_object") }),
    z.strictObject({
      type: z.literal("json_schema"),
      name: z.string().min(1).max(64),
      schema: JsonSchemaSubsetSchema,
      strict: z.literal(true).optional(),
    }),
  ]).optional(),
});

/**
 * Responses compatibility surface. Unsupported stateful and hosted-tool
 * fields are rejected rather than silently losing semantics.
 */
export const ResponsesRequestSchema = z.strictObject({
  model: z.string().min(1).max(200),
  input: z.union([
    z.string().min(1).max(1_000_000),
    z.array(ResponsesInputMessageSchema).min(1).max(512),
  ]),
  instructions: z.string().min(1).max(1_000_000).optional(),
  stream: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_output_tokens: z.number().int().positive().max(1_000_000).optional(),
  tools: z.array(ResponsesFunctionToolSchema).min(1).max(32).optional(),
  tool_choice: ResponsesToolChoiceSchema.optional(),
  text: ResponsesTextSchema.optional(),
  metadata: z.record(z.string().max(64), z.string().max(512)).optional(),
  user: z.string().min(1).max(128).optional(),
  router: RouterMetaSchema.optional(),
}).check((ctx) => {
  if (ctx.value.router?.mode !== undefined && ctx.value.model !== "auto") {
    ctx.issues.push({
      code: "custom",
      input: ctx.value.router.mode,
      path: ["router", "mode"],
      message: "router.mode is only valid when model is auto",
    });
  }
  if (ctx.value.tool_choice !== undefined && ctx.value.tools === undefined) {
    ctx.issues.push({
      code: "custom",
      input: ctx.value.tool_choice,
      path: ["tool_choice"],
      message: "tool_choice requires tools",
    });
  }
  if (ctx.value.stream === true && ctx.value.tools !== undefined) {
    ctx.issues.push({
      code: "custom",
      input: ctx.value.tools,
      path: ["tools"],
      message: "streaming function tools are not supported by this compatibility version",
    });
  }
});

export type ResponsesRequest = z.infer<typeof ResponsesRequestSchema>;

/** Model selectors accepted in the `model` field. */
export const AUTO_ALIASES = ["auto", "auto:intelligence", "auto:balance", "auto:cost"] as const;
export type AutoAlias = (typeof AUTO_ALIASES)[number];
export const STATIC_BASELINE_SELECTOR = "static:baseline";

/** Stable router error codes (TRD §5 error envelope). */
export const ROUTER_ERROR_CODES = [
  "router_auth_invalid",
  "router_key_revoked",
  "router_project_disabled",
  "router_validation_failed",
  "router_forbidden_header",
  "router_request_too_large",
  "router_model_unknown",
  "router_policy_denied",
  "router_budget_exceeded",
  "router_endpoint_unsupported",
  "router_not_found",
  "router_upstream_timeout",
  "router_upstream_failure",
  "router_config_error",
  "router_feedback_conflict",
  "router_internal_error",
] as const;

export type RouterErrorCode = (typeof ROUTER_ERROR_CODES)[number];

/** HTTP status for each router error code. */
export const ROUTER_ERROR_STATUS: Readonly<Record<RouterErrorCode, number>> = {
  router_auth_invalid: 401,
  router_key_revoked: 401,
  router_project_disabled: 403,
  router_validation_failed: 400,
  router_forbidden_header: 400,
  router_request_too_large: 413,
  router_model_unknown: 400,
  router_policy_denied: 403,
  router_budget_exceeded: 429,
  router_endpoint_unsupported: 501,
  router_not_found: 404,
  router_upstream_timeout: 504,
  router_upstream_failure: 502,
  router_config_error: 503,
  router_feedback_conflict: 409,
  router_internal_error: 500,
};

/** Error envelope returned by every /v1 endpoint on failure. */
export interface RouterErrorEnvelope {
  error: {
    type: "router_error";
    code: RouterErrorCode;
    message: string;
    request_id: string;
    details?: ReadonlyArray<{ path: string; code: string }>;
  };
}

/** Safe response headers attached to /v1 responses (TRD §5). */
export const ROUTER_HEADERS = {
  requestId: "x-router-request-id",
  model: "x-router-model",
  pool: "x-router-pool",
  /** Provider lane that served the request: `openrouter` | `openai` | `anthropic`. */
  lane: "x-router-lane",
  /** Named routing profile applied to the request (ADR-0031); `none` otherwise. */
  profile: "x-router-profile",
  policyVersion: "x-router-policy-version",
  reason: "x-router-reason",
  cacheStatus: "x-router-cache-status",
  fallbackCount: "x-router-fallback-count",
  experiment: "x-router-experiment",
  /** Deterministic local task complexity in [0,1]; `none` when N/A. */
  complexity: "x-router-complexity",
  complexityBand: "x-router-complexity-band",
  mode: "x-router-mode",
  task: "x-router-task",
  taskSubtype: "x-router-task-subtype",
  classifier: "x-router-classifier",
  /** Stage-5 adaptive overlay decision (ADR-0011 D9); `none` when off. */
  adaptive: "x-router-adaptive",
} as const;

/**
 * `x-router-cache-status` values: the ROUTER's own decision about exact
 * response caching (ADR-0008 D7). The router never claims hit/miss — that
 * would require a verified AI Gateway response contract.
 */
export const ROUTER_CACHE_STATUSES = ["skip", "eligible", "disabled"] as const;
export type RouterCacheStatus = (typeof ROUTER_CACHE_STATUSES)[number];

/** Router reason codes emitted as `x-router-reason` (metadata-only). */
export const ROUTER_REASONS = [
  "static_baseline",
  "kill_switch_static",
  "explicit_model",
  "mode_scored",
  "affinity_reuse",
  "fallback_used",
  "escalated",
  "no_eligible_static_baseline",
  "catalog_list",
] as const;
export type RouterReason = (typeof ROUTER_REASONS)[number];

/** Header prefixes callers may never set on inbound /v1 requests. */
export const FORBIDDEN_HEADER_PATTERNS: readonly RegExp[] = [/^cf-aig-/i, /^x-router-/i];

/**
 * `x-router-experiment` values: `none` when the request is not enrolled
 * in an experiment, otherwise `<opaqueExperimentId>:control|treatment`
 * (Stage 4, ADR-0010 D2). The experiment id is opaque; no cohort or
 * experiment data is caller-settable.
 */
export const ROUTER_EXPERIMENT_STATUSES = ["control", "treatment"] as const;
export type RouterExperimentCohort = (typeof ROUTER_EXPERIMENT_STATUSES)[number];

/** Serialize the safe experiment header value. */
export function experimentHeaderValue(
  experimentId: string,
  cohort: RouterExperimentCohort,
): string {
  return `${experimentId}:${cohort}`;
}

/**
 * Stage-5 adaptive cohorts (ADR-0011 D9): which arm of an active adaptive
 * deployment served the request. `safe` and `holdout` always serve the
 * literal `static:baseline` route; `learned`/`explore` serve a promoted
 * candidate. The value is metadata-only and never caller-settable.
 */
export const ROUTER_ADAPTIVE_COHORTS = ["holdout", "learned", "explore", "safe"] as const;
export type RouterAdaptiveCohort = (typeof ROUTER_ADAPTIVE_COHORTS)[number];

/** Bounded reason codes carried by the `x-router-adaptive` header. */
export const ROUTER_ADAPTIVE_REASONS = [
  "learned_hit",
  "explore",
  "holdout",
  "safe_static",
  "segment_missing",
  "promotion_revoked",
  "ineligible_candidate",
] as const;
export type RouterAdaptiveReason = (typeof ROUTER_ADAPTIVE_REASONS)[number];

/**
 * Serialize the safe adaptive header value:
 * `<runId>:<segmentPseudonym>:<cohort>:<reason>` — all bounded, opaque, and
 * metadata-only. The run id is the opaque Workflow instance id and the
 * segment pseudonym is a keyed HMAC truncation; neither reveals content or
 * identity.
 */
export function adaptiveHeaderValue(
  runId: string,
  segmentPseudonym: string,
  cohort: RouterAdaptiveCohort,
  reason: RouterAdaptiveReason,
): string {
  return `${runId}:${segmentPseudonym}:${cohort}:${reason}`;
}

/** Feedback signal types (Stage 4). Bounded enum; no free text. */
export const FEEDBACK_SIGNAL_TYPES = ["thumbs", "rating", "task_outcome"] as const;
export type FeedbackSignalType = (typeof FEEDBACK_SIGNAL_TYPES)[number];

/** Inbound identifier shape shared by request ids and idempotency keys. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * POST /v1/router/feedback request (Stage 4, ADR-0010 D3). Strict
 * object: unknown fields are rejected; reward is a normalized value in
 * [-1, 1]; no free text is accepted anywhere.
 */
export const FeedbackRequestSchema = z.strictObject({
  request_id: z.string().regex(ID_RE),
  signal_type: z.enum(FEEDBACK_SIGNAL_TYPES),
  reward: z.number().min(-1).max(1).finite(),
  validator_version: z.string().min(1).max(64),
  idempotency_key: z.string().regex(ID_RE).optional(),
});

export type FeedbackRequest = z.infer<typeof FeedbackRequestSchema>;

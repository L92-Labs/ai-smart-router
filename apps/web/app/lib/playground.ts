/**
 * Pure helpers for the console Playground: request construction, the
 * `/v1/models` discovery shape, SSE decoding, router response metadata,
 * and the stable RouterError envelope. No React, no I/O — unit-tested in
 * `test/playground.test.ts`.
 */
import { ROUTER_HEADERS } from "@ai-smart-router/shared";

export const PLAYGROUND_POSTURES = ["intelligence", "balance", "cost"] as const;
export type PlaygroundPosture = (typeof PLAYGROUND_POSTURES)[number];

/**
 * The three model tiers the operator can target:
 * - `auto`  — the portable alias with a posture (`router.mode`);
 * - `pool`  — `auto` scoped to a named pool (`router.pool`), posture still applies;
 * - `model` — an explicit catalog alias (no posture: the API rejects `router.mode` there).
 */
export type PlaygroundTarget =
  | { kind: "auto"; mode: PlaygroundPosture }
  | { kind: "pool"; pool: string; mode: PlaygroundPosture }
  | { kind: "model"; alias: string };

export interface PlaygroundTurn {
  role: "user" | "assistant";
  content: string;
  /** Failed assistant turns are shown but never replayed as history. */
  failed?: boolean;
}

export interface PlaygroundOptions {
  target: PlaygroundTarget;
  /** Routing profile id for `router.profile`; null = omit (project default applies). */
  profile: string | null;
  system: string;
  turns: readonly PlaygroundTurn[];
  temperature?: number;
  maxTokens?: number;
}

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export interface PlaygroundRequestBody {
  model: string;
  messages: ChatMessage[];
  stream: true;
  temperature?: number;
  max_tokens?: number;
  router?: { mode?: PlaygroundPosture; pool?: string; profile?: string };
}

/** History sent upstream: optional system prompt, then non-empty, non-failed turns. */
export function playgroundMessages(system: string, turns: readonly PlaygroundTurn[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (system.trim().length > 0) messages.push({ role: "system", content: system });
  for (const turn of turns) {
    if (turn.failed === true || turn.content.trim().length === 0) continue;
    messages.push({ role: turn.role, content: turn.content });
  }
  return messages;
}

export function buildPlaygroundRequest(options: PlaygroundOptions): PlaygroundRequestBody {
  const { target } = options;
  const router: NonNullable<PlaygroundRequestBody["router"]> = {};
  if (target.kind !== "model") router.mode = target.mode;
  if (target.kind === "pool") router.pool = target.pool;
  if (options.profile !== null && options.profile.length > 0) router.profile = options.profile;
  const body: PlaygroundRequestBody = {
    model: target.kind === "model" ? target.alias : "auto",
    messages: playgroundMessages(options.system, options.turns),
    stream: true,
  };
  if (options.temperature !== undefined && Number.isFinite(options.temperature)) {
    body.temperature = Math.max(0, Math.min(2, options.temperature));
  }
  if (options.maxTokens !== undefined && Number.isInteger(options.maxTokens) && options.maxTokens > 0) {
    body.max_tokens = options.maxTokens;
  }
  if (Object.keys(router).length > 0) body.router = router;
  return body;
}

export function describeTarget(target: PlaygroundTarget): string {
  if (target.kind === "auto") return `auto · ${target.mode}`;
  if (target.kind === "pool") return `pool ${target.pool} · ${target.mode}`;
  return target.alias;
}

// ---- /v1/models discovery --------------------------------------------------

export interface PlaygroundPool {
  id: string;
  label: string;
  models: string[];
  baseline: string | null;
}

export interface PlaygroundCatalog {
  models: string[];
  pools: PlaygroundPool[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

/** Defensive parse of `GET /v1/models` (`{ data: [{id}], pools: [{id,label,models,baseline}] }`). */
export function parseModelsResponse(body: unknown): PlaygroundCatalog | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  const models = body.data
    .map((entry) => (isRecord(entry) && typeof entry.id === "string" ? entry.id : null))
    .filter((id): id is string => id !== null && id.length > 0);
  const pools = (Array.isArray(body.pools) ? body.pools : [])
    .filter(isRecord)
    .filter((pool) => typeof pool.id === "string" && pool.id.length > 0)
    .map((pool) => ({
      id: pool.id as string,
      label: typeof pool.label === "string" && pool.label.length > 0 ? pool.label : (pool.id as string),
      models: stringList(pool.models),
      baseline: typeof pool.baseline === "string" ? pool.baseline : null,
    }));
  return { models, pools };
}

/** Group explicit aliases by pool for `<optgroup>` rendering; unpooled aliases land in "Other". */
export function groupModelsByPool(catalog: PlaygroundCatalog): Array<{ label: string; models: string[] }> {
  const seen = new Set<string>();
  const groups: Array<{ label: string; models: string[] }> = [];
  const permitted = new Set(catalog.models);
  for (const pool of catalog.pools) {
    const models = pool.models.filter((alias) => permitted.has(alias) && !seen.has(alias));
    for (const alias of models) seen.add(alias);
    if (models.length > 0) groups.push({ label: pool.label, models });
  }
  const rest = catalog.models.filter((alias) => !seen.has(alias));
  if (rest.length > 0) groups.push({ label: groups.length === 0 ? "Models" : "Other", models: rest });
  return groups;
}

// ---- Server-sent events ----------------------------------------------------

/**
 * Incremental SSE decoder. `push` accepts decoded text chunks and returns the
 * `data` payloads of every completed event; `flush` returns a trailing event
 * without a blank-line terminator. Comment lines and non-data fields are ignored.
 */
export function createSseParser(): { push: (chunk: string) => string[]; flush: () => string[] } {
  let buffer = "";
  const eventData = (block: string): string | null => {
    const lines: string[] = [];
    for (const raw of block.split(/\r?\n|\r/)) {
      if (!raw.startsWith("data:")) continue;
      lines.push(raw.slice(raw.startsWith("data: ") ? 6 : 5));
    }
    return lines.length === 0 ? null : lines.join("\n");
  };
  const drain = (final: boolean): string[] => {
    const out: string[] = [];
    const parts = buffer.split(/\r?\n\r?\n|\r\r/);
    buffer = final ? "" : (parts.pop() ?? "");
    for (const part of parts) {
      const data = eventData(part);
      if (data !== null) out.push(data);
    }
    return out;
  };
  return {
    push(chunk) {
      buffer += chunk;
      return drain(false);
    },
    flush() {
      return drain(true);
    },
  };
}

export interface StreamUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export type StreamEvent =
  | { kind: "done" }
  | { kind: "delta"; content: string; finishReason: string | null; usage: StreamUsage | null }
  | { kind: "error"; code: string; message: string }
  | { kind: "ignore" };

function usageFrom(value: unknown): StreamUsage | null {
  if (!isRecord(value)) return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return { promptTokens: num(value.prompt_tokens), completionTokens: num(value.completion_tokens) };
}

function errorFrom(value: unknown, fallbackCode: string): { code: string; message: string } {
  if (!isRecord(value)) return { code: fallbackCode, message: typeof value === "string" ? value : "stream error" };
  const code = typeof value.code === "string" ? value.code : typeof value.code === "number" ? String(value.code) : fallbackCode;
  const message = typeof value.message === "string" ? value.message : "stream error";
  return { code, message: message.slice(0, 500) };
}

/** Interpret one OpenAI-style `chat.completion.chunk` SSE payload. */
export function interpretStreamPayload(data: string): StreamEvent {
  const trimmed = data.trim();
  if (trimmed === "[DONE]") return { kind: "done" };
  if (trimmed.length === 0) return { kind: "ignore" };
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return { kind: "ignore" };
  }
  if (!isRecord(json)) return { kind: "ignore" };
  if (json.error !== undefined && json.error !== null) {
    return { kind: "error", ...errorFrom(json.error, "router_upstream_failure") };
  }
  const choice = Array.isArray(json.choices) && isRecord(json.choices[0]) ? json.choices[0] : null;
  const delta = choice !== null && isRecord(choice.delta) ? choice.delta : null;
  const content = delta !== null && typeof delta.content === "string" ? delta.content : "";
  const finishReason = choice !== null && typeof choice.finish_reason === "string" ? choice.finish_reason : null;
  const usage = usageFrom(json.usage);
  if (content === "" && finishReason === null && usage === null) return { kind: "ignore" };
  return { kind: "delta", content, finishReason, usage };
}

/** Non-streamed fallback (`chat.completion` JSON) for responses the router buffered. */
export function interpretCompletionJson(body: unknown): { content: string; finishReason: string | null; usage: StreamUsage | null } | null {
  if (!isRecord(body) || !Array.isArray(body.choices) || !isRecord(body.choices[0])) return null;
  const choice = body.choices[0];
  const message = isRecord(choice.message) ? choice.message : null;
  return {
    content: message !== null && typeof message.content === "string" ? message.content : "",
    finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
    usage: usageFrom(body.usage),
  };
}

// ---- Router response metadata ----------------------------------------------

/** `x-router-*` response metadata; `none`/absent values become null. */
export interface RouterResponseMeta {
  requestId: string | null;
  model: string | null;
  lane: string | null;
  pool: string | null;
  profile: string | null;
  mode: string | null;
  policyVersion: string | null;
  cacheStatus: string | null;
  reason: string | null;
  fallbackCount: number | null;
  complexity: string | null;
  complexityBand: string | null;
  task: string | null;
  taskSubtype: string | null;
  classifier: string | null;
  experiment: string | null;
  adaptive: string | null;
  jev: string | null;
}

interface HeaderSource {
  get(name: string): string | null;
}

export function readRouterMeta(headers: HeaderSource): RouterResponseMeta {
  const read = (name: string): string | null => {
    const value = headers.get(name)?.trim() ?? "";
    return value.length === 0 || value === "none" ? null : value.slice(0, 200);
  };
  const fallbacks = read(ROUTER_HEADERS.fallbackCount);
  const parsedFallbacks = fallbacks === null ? null : Number.parseInt(fallbacks, 10);
  return {
    requestId: read(ROUTER_HEADERS.requestId),
    model: read(ROUTER_HEADERS.model),
    lane: read(ROUTER_HEADERS.lane),
    pool: read(ROUTER_HEADERS.pool),
    profile: read(ROUTER_HEADERS.profile),
    mode: read(ROUTER_HEADERS.mode),
    policyVersion: read(ROUTER_HEADERS.policyVersion),
    cacheStatus: read(ROUTER_HEADERS.cacheStatus),
    reason: read(ROUTER_HEADERS.reason),
    fallbackCount: parsedFallbacks === null || !Number.isFinite(parsedFallbacks) ? null : parsedFallbacks,
    complexity: read(ROUTER_HEADERS.complexity),
    complexityBand: read(ROUTER_HEADERS.complexityBand),
    task: read(ROUTER_HEADERS.task),
    taskSubtype: read(ROUTER_HEADERS.taskSubtype),
    classifier: read(ROUTER_HEADERS.classifier),
    experiment: read(ROUTER_HEADERS.experiment),
    adaptive: read(ROUTER_HEADERS.adaptive),
    jev: read("x-router-jev") === "skipped" ? null : read("x-router-jev"),
  };
}

// ---- Errors -----------------------------------------------------------------

export interface PlaygroundError {
  status: number | null;
  code: string;
  message: string;
  requestId: string | null;
}

/**
 * Normalize a failed response. Recognizes the stable RouterError envelope
 * (`{ error: { type: "router_error", code, message, request_id } }`) and the
 * dashboard Worker envelope (`{ ok: false, error: { code, message } }`).
 */
export function parseErrorResponse(status: number, bodyText: string, headerRequestId: string | null): PlaygroundError {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    parsed = null;
  }
  if (isRecord(parsed) && isRecord(parsed.error)) {
    const error = parsed.error;
    return {
      status,
      code: typeof error.code === "string" && error.code.length > 0 ? error.code : `http_${status}`,
      message: typeof error.message === "string" ? error.message.slice(0, 500) : `Request failed with HTTP ${status}`,
      requestId: typeof error.request_id === "string" ? error.request_id : headerRequestId,
    };
  }
  return { status, code: `http_${status}`, message: `Request failed with HTTP ${status}`, requestId: headerRequestId };
}

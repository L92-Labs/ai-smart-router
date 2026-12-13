/** Curated OpenAI-compatible forwarding shared by primary and shadows. */
import type { ChatCompletionRequest, ResponseFormat } from "@ai-smart-router/shared";
import type { CatalogEntry } from "../catalog/catalog";
import {
  DEFAULT_PROVIDER_ROUTING_CONFIG,
  openRouterProviderPreferences,
  type ProviderRoutingConfig,
} from "../provider-routing/types";
import type { ProviderLane } from "../providers/lane";
import { laneUpstreamModel } from "../providers/lane";

export function hasToolSurface(req: ChatCompletionRequest): boolean {
  if (req.tools !== undefined || req.tool_choice !== undefined) return true;
  return req.messages.some((message) => {
    if (message.role === "tool") return true;
    return message.role === "assistant" && message.tool_calls !== undefined;
  });
}

function normalizeResponseFormat(format: ResponseFormat | undefined): Record<string, unknown> | undefined {
  if (format === undefined) return undefined;
  if (format.type === "json_object") return { type: "json_object" };
  return {
    type: "json_schema",
    json_schema: {
      name: format.json_schema.name ?? "router_schema",
      strict: true,
      schema: format.json_schema.schema,
    },
  };
}

/**
 * Forward known fields only; consume `router`, replace model, add no
 * secrets. Lane-aware (ADR-0028): the OpenRouter `provider` endpoint
 * preferences and the catalog reasoning preset are lane-specific —
 * direct lanes get the vendor-native body (OpenAI receives
 * `reasoning_effort`; Anthropic strips both before its own Messages
 * translation in the adapter).
 */
export function buildForwardBody(
  req: ChatCompletionRequest,
  provider: CatalogEntry["provider"],
  providerRouting: ProviderRoutingConfig = DEFAULT_PROVIDER_ROUTING_CONFIG,
  lane: ProviderLane = "openrouter",
): Record<string, unknown> {
  const nativeModel = laneUpstreamModel(provider, lane) ?? provider.upstreamModel;
  // Coding agents echo assistant reasoning / OpenAI-compatible residue
  // in tool-loop history; the boundary accepted it for shape-checking
  // and strips it here so those fields never re-enter an upstream
  // request (ADR-0041 reasoning_content; ADR-0044 refusal/reasoning/
  // annotations/tool_calls.index).
  const messages = req.messages.map((message) => {
    if (message.role !== "assistant") return message;
    const {
      reasoning_content: _reasoningContent,
      reasoning: _reasoning,
      reasoning_details: _reasoningDetails,
      refusal: _refusal,
      annotations: _annotations,
      ...rest
    } = message;
    void _reasoningContent;
    void _reasoning;
    void _reasoningDetails;
    void _refusal;
    void _annotations;
    if (rest.tool_calls === undefined) return rest;
    return {
      ...rest,
      tool_calls: rest.tool_calls.map((call) => {
        const { index: _index, ...forwardCall } = call;
        void _index;
        return forwardCall;
      }),
    };
  });
  const forward: Record<string, unknown> = {
    model: nativeModel,
    messages,
  };
  const passthroughKeys = [
    "stream",
    "stream_options",
    "temperature",
    "top_p",
    "max_tokens",
    "max_completion_tokens",
    "n",
    "stop",
    "presence_penalty",
    "frequency_penalty",
    "seed",
    "user",
    "tools",
    "tool_choice",
  ] as const;
  for (const key of passthroughKeys) {
    const value = req[key];
    if (value !== undefined) forward[key] = value;
  }
  // `stream_options.include_usage` only applies to a streaming call, and
  // the Anthropic Messages API rejects unknown fields — that lane's SSE
  // translation synthesizes the usage chunk itself.
  if (req.stream !== true || lane === "anthropic") {
    delete forward.stream_options;
  }
  const responseFormat = normalizeResponseFormat(req.response_format);
  if (responseFormat !== undefined) forward.response_format = responseFormat;
  if (lane === "openrouter") {
    if (provider.requestPreset?.reasoning !== undefined) {
      forward.reasoning = { effort: provider.requestPreset.reasoning.effort };
    }
    forward.provider = openRouterProviderPreferences(
      providerRouting,
      responseFormat !== undefined || hasToolSurface(req),
    );
  } else if (lane === "openai") {
    // OpenAI's GPT-6 family rejects the legacy `max_tokens` parameter —
    // the vendor-native control is `max_completion_tokens`. Translate so
    // the OpenAI-compatible caller facade survives the lane hop; when
    // the caller already sent max_completion_tokens it wins.
    if (forward.max_tokens !== undefined && forward.max_completion_tokens === undefined) {
      forward.max_completion_tokens = forward.max_tokens;
    }
    delete forward.max_tokens;
    if (provider.requestPreset?.reasoning !== undefined) {
      // Vendor-native reasoning control; same catalog preset, same
      // enforced effort, callers still cannot override it.
      forward.reasoning_effort = provider.requestPreset.reasoning.effort;
    }
  } else if (lane === "zai") {
    // ADR-0030: GLM-5.3-family reasoning is always on and catalog-pinned.
    // `reasoning_effort` is the Z.AI-native low|high|max control; the
    // OpenRouter lane stays on provider defaults.
    forward.thinking = { type: "enabled" };
    if (provider.zaiReasoningEffort !== undefined) {
      forward.reasoning_effort = provider.zaiReasoningEffort;
    }
  }
  return forward;
}

/**
 * OpenAI Chat Completions ⇄ Anthropic Messages translation (ADR-0028).
 *
 * The Anthropic provider mount behind AI Gateway exposes the native
 * Messages API (`/v1/messages`), not the OpenAI surface. Direct-lane
 * traffic therefore crosses a pure, deterministic translation boundary:
 *
 *   caller (OpenAI shape) → router forward body → Anthropic request
 *   Anthropic response/SSE → OpenAI response/SSE → caller
 *
 * The translation is structural only: no prompt content is logged,
 * stored, or modified semantically. Provider errors never cross it —
 * the adapter maps non-2xx statuses into the router error envelope
 * before translation runs. Unknown fields are dropped, never guessed.
 *
 * Unsupported on this lane (lane eligibility keeps these off Anthropic):
 * structured outputs (`response_format`) and reasoning presets. Tool
 * use is translated natively (definitions, assistant `tool_calls`,
 * `tool` results, streamed `tool_use` blocks).
 */

// ---------------------------------------------------------------------------
// Anthropic wire types (structural; no provider SDK dependency).

export interface AnthropicTextBlock {
  type: "text";
  text: string;
}

export interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
}

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock;

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Bounded response envelope cap for in-Worker non-streaming translation. */
export const MAX_TRANSLATED_BODY_BYTES = 8_388_608;

// ---------------------------------------------------------------------------
// Request translation: OpenAI forward body → Anthropic Messages body.

function toolsToAnthropic(forward: Record<string, unknown>): AnthropicTool[] {
  const out: AnthropicTool[] = [];
  for (const tool of asArray(forward.tools)) {
    if (!isRecord(tool) || !isRecord(tool.function)) continue;
    const name = asString(tool.function.name);
    if (name === undefined || name.length === 0) continue;
    const entry: AnthropicTool = { name, input_schema: tool.function.parameters ?? { type: "object" } };
    const description = asString(tool.function.description);
    if (description !== undefined) entry.description = description;
    out.push(entry);
  }
  return out;
}

/**
 * Map OpenAI `tool_choice` onto Anthropic's vocabulary. `"none"` is
 * expressed by omitting the tools entirely; `"required"` maps to
 * `{"type":"any"}`; a named function maps to `{"type":"tool"}`.
 */
function toolChoiceToAnthropic(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value === "required") return { type: "any" };
  if (isRecord(value) && isRecord(value.function) && typeof value.function.name === "string") {
    return { type: "tool", name: value.function.name };
  }
  if (value === "auto") return { type: "auto" };
  return undefined;
}

function assistantToolUseBlocks(message: Record<string, unknown>): AnthropicContentBlock[] {
  const blocks: AnthropicContentBlock[] = [];
  const text = asString(message.content);
  if (text !== undefined && text.length > 0) blocks.push({ type: "text", text });
  for (const call of asArray(message.tool_calls)) {
    if (!isRecord(call) || !isRecord(call.function)) continue;
    const id = asString(call.id);
    const name = asString(call.function.name);
    if (id === undefined || name === undefined) continue;
    let input: unknown = {};
    try {
      const parsed: unknown = JSON.parse(
        typeof call.function.arguments === "string" && call.function.arguments.length > 0
          ? call.function.arguments
          : "{}",
      );
      if (isRecord(parsed)) input = parsed;
    } catch {
      input = {};
    }
    blocks.push({ type: "tool_use", id, name, input });
  }
  return blocks;
}

/**
 * Translate a router forward body (OpenAI Chat Completions shape, with
 * the OpenRouter `provider` object and `reasoning` preset already
 * removed) into an Anthropic Messages request. `maxOutputTokensDefault`
 * backs Anthropic's required `max_tokens` when the caller sent none.
 */
export function anthropicChatRequest(
  forward: Record<string, unknown>,
  opts: { nativeModel: string; maxOutputTokensDefault: number },
): Record<string, unknown> {
  const messages = asArray(forward.messages);
  const systems: string[] = [];
  const anthropicMessages: AnthropicMessage[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    const role = asString(raw.role);
    if (role === "system") {
      const text = asString(raw.content);
      if (text !== undefined && text.length > 0) systems.push(text);
      continue;
    }
    if (role === "user") {
      const text = asString(raw.content);
      if (text !== undefined) anthropicMessages.push({ role: "user", content: text });
      continue;
    }
    if (role === "assistant") {
      const blocks = assistantToolUseBlocks(raw);
      if (blocks.length > 0) anthropicMessages.push({ role: "assistant", content: blocks });
      continue;
    }
    if (role === "tool") {
      const content = asString(raw.content);
      const toolUseId = asString(raw.tool_call_id);
      if (content === undefined || toolUseId === undefined) continue;
      anthropicMessages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolUseId, content }],
      });
    }
  }

  const requestedOutput =
    typeof forward.max_tokens === "number"
      ? forward.max_tokens
      : typeof forward.max_completion_tokens === "number"
        ? forward.max_completion_tokens
        : undefined;
  const maxTokens = Math.max(
    1,
    Math.min(opts.maxOutputTokensDefault, Math.ceil(requestedOutput ?? opts.maxOutputTokensDefault)),
  );

  const body: Record<string, unknown> = {
    model: opts.nativeModel,
    max_tokens: maxTokens,
    messages: anthropicMessages,
  };
  if (systems.length > 0) body.system = systems.join("\n\n");
  if (typeof forward.temperature === "number") body.temperature = forward.temperature;
  if (typeof forward.top_p === "number") body.top_p = forward.top_p;
  if (typeof forward.stream === "boolean") body.stream = forward.stream;
  const stop = forward.stop;
  if (typeof stop === "string") body.stop_sequences = [stop];
  else if (Array.isArray(stop)) {
    const sequences = stop.filter((s): s is string => typeof s === "string");
    if (sequences.length > 0) body.stop_sequences = sequences;
  }
  // `tool_choice: "none"` removes the tool surface entirely; other
  // choices translate onto Anthropic's constrained-selection types.
  if (forward.tool_choice === "none") {
    // tools omitted
  } else {
    const tools = toolsToAnthropic(forward);
    if (tools.length > 0) {
      body.tools = tools;
      const choice = toolChoiceToAnthropic(forward.tool_choice);
      if (choice !== undefined) body.tool_choice = choice;
    }
  }
  return body;
}

// ---------------------------------------------------------------------------
// Response translation: Anthropic Messages JSON → OpenAI chat.completion.

function finishReasonFor(stopReason: unknown): string {
  switch (stopReason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      // end_turn, stop_sequence, and anything unrecognized.
      return "stop";
  }
}

function blocksToMessage(content: unknown): {
  content: string | null;
  toolCalls: unknown[];
} {
  let text = "";
  const toolCalls: unknown[] = [];
  for (const block of asArray(content)) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    } else if (block.type === "tool_use") {
      const id = asString(block.id);
      const name = asString(block.name);
      if (id === undefined || name === undefined) continue;
      toolCalls.push({
        id,
        type: "function",
        function: {
          name,
          arguments: isRecord(block.input) ? JSON.stringify(block.input) : "{}",
        },
      });
    }
  }
  return { content: text.length > 0 ? text : null, toolCalls };
}

/** Translate one non-streaming Anthropic Messages response object. */
export function chatCompletionFromAnthropic(
  json: unknown,
  upstreamModel: string,
): Record<string, unknown> {
  const source = isRecord(json) ? json : {};
  const { content, toolCalls } = blocksToMessage(source.content);
  const usageSource = isRecord(source.usage) ? source.usage : {};
  const promptTokens = typeof usageSource.input_tokens === "number" ? usageSource.input_tokens : 0;
  const completionTokens =
    typeof usageSource.output_tokens === "number" ? usageSource.output_tokens : 0;
  const id = `chatcmpl-${asString(source.id) ?? crypto.randomUUID()}`;
  const message: Record<string, unknown> = { role: "assistant", content };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: upstreamModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReasonFor(source.stop_reason),
        logprobs: null,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

// ---------------------------------------------------------------------------
// Stream translation: Anthropic SSE → OpenAI chat.completion.chunk SSE.

interface StreamState {
  id: string;
  created: number;
  model: string;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  nextToolIndex: number;
  /** Anthropic content-block index → OpenAI tool_calls index. */
  toolIndexes: Map<number, number>;
  finished: boolean;
}

function chunkEnvelope(state: StreamState): Record<string, unknown> {
  return {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.model,
  };
}

function dataChunk(state: StreamState, delta: Record<string, unknown>, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    ...chunkEnvelope(state),
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  })}\n\n`;
}

/** One bounded Anthropic SSE event after parsing. */
interface SseEvent {
  event?: string;
  data: string;
}

export function parseSseBlock(block: string): SseEvent | null {
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

/**
 * Handle one parsed Anthropic SSE event, returning the OpenAI chunk
 * fragments to emit. Mutates the stream state; never throws on
 * provider shape surprises (unknown events are dropped).
 */
export function handleAnthropicStreamEvent(
  parsed: unknown,
  state: StreamState,
): { chunks: string[]; fatal: boolean } {
  if (!isRecord(parsed)) return { chunks: [], fatal: false };
  if (parsed.type === "error") return { chunks: [], fatal: true };

  if (parsed.type === "message_start") {
    const message = isRecord(parsed.message) ? parsed.message : {};
    state.id = `chatcmpl-${asString(message.id) ?? state.id}`;
    const usage = isRecord(message.usage) ? message.usage : {};
    if (typeof usage.input_tokens === "number") state.inputTokens = usage.input_tokens;
    // OpenAI's first chunk announces the assistant role.
    return { chunks: [dataChunk(state, { role: "assistant", content: "" }, null)], fatal: false };
  }

  if (parsed.type === "content_block_start") {
    const block = isRecord(parsed.content_block) ? parsed.content_block : {};
    if (block.type === "tool_use") {
      const index = typeof parsed.index === "number" ? parsed.index : state.nextToolIndex;
      const toolIndex = state.nextToolIndex++;
      state.toolIndexes.set(index, toolIndex);
      const delta = {
        tool_calls: [
          {
            index: toolIndex,
            id: asString(block.id) ?? `call_${toolIndex}`,
            type: "function",
            function: { name: asString(block.name) ?? "", arguments: "" },
          },
        ],
      };
      return { chunks: [dataChunk(state, delta, null)], fatal: false };
    }
    return { chunks: [], fatal: false };
  }

  if (parsed.type === "content_block_delta") {
    const delta = isRecord(parsed.delta) ? parsed.delta : {};
    if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
      return { chunks: [dataChunk(state, { content: delta.text }, null)], fatal: false };
    }
    if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
      const index = typeof parsed.index === "number" ? parsed.index : -1;
      const toolIndex = state.toolIndexes.get(index);
      if (toolIndex === undefined) return { chunks: [], fatal: false };
      return {
        chunks: [
          dataChunk(
            state,
            { tool_calls: [{ index: toolIndex, function: { arguments: delta.partial_json } }] },
            null,
          ),
        ],
        fatal: false,
      };
    }
    return { chunks: [], fatal: false };
  }

  if (parsed.type === "message_delta") {
    const delta = isRecord(parsed.delta) ? parsed.delta : {};
    state.finishReason = finishReasonFor(delta.stop_reason);
    const usage = isRecord(parsed.usage) ? parsed.usage : {};
    if (typeof usage.output_tokens === "number") state.outputTokens = usage.output_tokens;
    return { chunks: [], fatal: false };
  }

  if (parsed.type === "message_stop") {
    const chunks = [dataChunk(state, {}, state.finishReason ?? "stop")];
    // OpenAI's include_usage convention: a final chunk with empty
    // choices carries usage — exactly what the router telemetry reads.
    const usage =
      state.inputTokens === null && state.outputTokens === null
        ? null
        : {
            prompt_tokens: state.inputTokens ?? 0,
            completion_tokens: state.outputTokens ?? 0,
            total_tokens: (state.inputTokens ?? 0) + (state.outputTokens ?? 0),
          };
    chunks.push(
      `data: ${JSON.stringify({ ...chunkEnvelope(state), choices: [], usage })}\n\n`,
    );
    chunks.push("data: [DONE]\n\n");
    state.finished = true;
    return { chunks, fatal: false };
  }

  // ping and unknown event types are dropped.
  return { chunks: [], fatal: false };
}

function initialStreamState(model: string): StreamState {
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model,
    finishReason: null,
    inputTokens: null,
    outputTokens: null,
    nextToolIndex: 0,
    toolIndexes: new Map<number, number>(),
    finished: false,
  };
}

/**
 * Wrap an Anthropic SSE byte stream into an OpenAI-compatible chunk
 * stream. Identity pass-through framing is never attempted: every
 * upstream event is parsed and re-emitted so callers only ever see the
 * contract shape. A mid-stream provider error aborts the output body
 * (the observer records the failure); upstream bytes are never proxied.
 */
export function translateAnthropicSseToChat(
  source: ReadableStream<Uint8Array>,
  upstreamModel: string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state = initialStreamState(upstreamModel);
  let buffer = "";

  const drain = (final: boolean): { out: string; fatal: boolean } => {
    let out = "";
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (match === null || match.index === undefined) {
        if (final && buffer.trim().length > 0) {
          const event = parseSseBlock(buffer);
          buffer = "";
          if (event !== null) {
            try {
              const parsed: unknown = JSON.parse(event.data);
              const result = handleAnthropicStreamEvent(parsed, state);
              out += result.chunks.join("");
              if (result.fatal) return { out, fatal: true };
            } catch {
              // Malformed provider JSON is dropped, never proxied.
            }
          }
        } else if (final) {
          buffer = "";
        }
        break;
      }
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const event = parseSseBlock(block);
      if (event === null) continue;
      try {
        const parsed: unknown = JSON.parse(event.data);
        const result = handleAnthropicStreamEvent(parsed, state);
        out += result.chunks.join("");
        if (result.fatal) return { out, fatal: true };
        if (state.finished) break;
      } catch {
        // Malformed provider JSON is dropped, never proxied.
      }
    }
    return { out, fatal: false };
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const reader = source.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { out, fatal } = drain(false);
          if (fatal) {
            controller.error(new Error("router_upstream_failure"));
            return;
          }
          if (state.finished) {
            if (out.length > 0) controller.enqueue(encoder.encode(out));
            controller.close();
            return;
          }
          if (out.length > 0) {
            controller.enqueue(encoder.encode(out));
            return;
          }
        }
        buffer += decoder.decode();
        const { out, fatal } = drain(true);
        if (fatal) {
          controller.error(new Error("router_upstream_failure"));
          return;
        }
        let trailing = out;
        if (!state.finished) {
          // Upstream ended without message_stop: still close the
          // caller's stream cleanly with whatever finish reason we have.
          trailing += dataChunk(state, {}, state.finishReason ?? "stop");
          trailing += "data: [DONE]\n\n";
        }
        if (trailing.length > 0) controller.enqueue(encoder.encode(trailing));
        controller.close();
      } catch (err) {
        controller.error(err instanceof Error ? err : new Error("router_upstream_failure"));
      } finally {
        reader.releaseLock();
      }
    },
    cancel(reason) {
      return source.cancel(reason).catch(() => undefined);
    },
  });
}

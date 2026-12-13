import { ResponsesRequestSchema, type ResponsesRequest } from "@ai-smart-router/shared";
import type { Context } from "hono";
import { RouterError } from "../../errors";
import { validateRouterEnv } from "../../env";
import type { AppContext } from "../../middleware";
import { requestId } from "../../logger";
import { isApplicationJson, readBodyCapped } from "../../util/body";

type AppCtx = Context<AppContext>;
type Delegate = (request: Request) => Promise<Response>;
const MAX_TRANSLATED_RESPONSE_BYTES = 8_388_608;

function validationDetails(error: { issues: Array<{ path: PropertyKey[]; code: string; keys?: unknown }> }) {
  return error.issues.flatMap((issue) => {
    if (issue.path.length > 0) return [{ path: issue.path.map(String).join("."), code: issue.code }];
    return Array.isArray(issue.keys)
      ? issue.keys.map((key) => ({ path: String(key), code: issue.code }))
      : [{ path: "(root)", code: issue.code }];
  });
}

function toChatBody(input: ResponsesRequest): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  if (input.instructions !== undefined) messages.push({ role: "system", content: input.instructions });
  if (typeof input.input === "string") messages.push({ role: "user", content: input.input });
  else for (const message of input.input) messages.push({ role: message.role === "developer" ? "system" : message.role, content: message.content });
  const format = input.text?.format;
  const responseFormat = format === undefined || format.type === "text" ? undefined
    : format.type === "json_object" ? { type: "json_object" }
      : { type: "json_schema", json_schema: { name: format.name, schema: format.schema, strict: format.strict } };
  return {
    model: input.model, messages, stream: input.stream, temperature: input.temperature,
    top_p: input.top_p, max_completion_tokens: input.max_output_tokens, user: input.user,
    router: input.router,
    ...(input.tools === undefined ? {} : { tools: input.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) }),
    ...(input.tool_choice === undefined ? {} : { tool_choice: typeof input.tool_choice === "string" ? input.tool_choice : { type: "function", function: { name: input.tool_choice.name } } }),
    ...(responseFormat === undefined ? {} : { response_format: responseFormat }),
  };
}

function cleanUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanUndefined);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined).map(([key, child]) => [key, cleanUndefined(child)]));
}

async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  if (response.body === null) throw new RouterError("router_upstream_failure", "upstream response body missing");
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_TRANSLATED_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new RouterError("router_upstream_failure", "upstream response exceeds compatibility limit");
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    const value = JSON.parse(text + decoder.decode()) as unknown;
    if (typeof value !== "object" || value === null) throw new Error("shape");
    return value as Record<string, unknown>;
  } catch {
    throw new RouterError("router_upstream_failure", "upstream response is not valid JSON");
  }
}

function responsesObject(chat: Record<string, unknown>, fallbackId: string): Record<string, unknown> {
  const choices = Array.isArray(chat.choices) ? chat.choices : [];
  const choice = typeof choices[0] === "object" && choices[0] !== null ? choices[0] as Record<string, unknown> : {};
  const message = typeof choice.message === "object" && choice.message !== null ? choice.message as Record<string, unknown> : {};
  const output: Array<Record<string, unknown>> = [];
  if (typeof message.content === "string") output.push({ id: `msg_${fallbackId}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: message.content, annotations: [], logprobs: [] }] });
  if (Array.isArray(message.tool_calls)) for (const raw of message.tool_calls) {
    if (typeof raw !== "object" || raw === null) continue;
    const call = raw as Record<string, unknown>;
    const fn = typeof call.function === "object" && call.function !== null ? call.function as Record<string, unknown> : {};
    const callId = typeof call.id === "string" ? call.id : crypto.randomUUID();
    output.push({ id: callId, type: "function_call", status: "completed", call_id: callId, name: typeof fn.name === "string" ? fn.name : "unknown", arguments: typeof fn.arguments === "string" ? fn.arguments : "{}" });
  }
  const usage = typeof chat.usage === "object" && chat.usage !== null ? chat.usage as Record<string, unknown> : {};
  const inputTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const outputTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
  return cleanUndefined({
    id: typeof chat.id === "string" ? chat.id.replace(/^chatcmpl-/, "resp_") : `resp_${fallbackId}`,
    object: "response", created_at: typeof chat.created === "number" ? chat.created : Math.floor(Date.now() / 1000),
    status: "completed", error: null, incomplete_details: null, instructions: null,
    max_output_tokens: null, model: chat.model, output, parallel_tool_calls: true,
    previous_response_id: null, reasoning: null, store: false, temperature: null,
    text: { format: { type: "text" } }, tool_choice: "auto", tools: [], top_p: null,
    truncation: "disabled", usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: outputTokens, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: inputTokens + outputTokens },
    user: null, metadata: {},
  }) as Record<string, unknown>;
}

function sseEvent(type: string, data: Record<string, unknown>, sequence: number): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence, ...data })}\n\n`;
}

function translateChatStream(body: ReadableStream<Uint8Array>, responseId: string): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let text = "";
  let sequence = 0;
  let lifecycleOpened = false;
  let messageOpened = false;
  let usage: Record<string, unknown> = {};
  const base = () => ({ id: responseId, object: "response", status: "in_progress", output: [] });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!lifecycleOpened) {
        lifecycleOpened = true;
        controller.enqueue(encoder.encode(
          sseEvent("response.created", { response: base() }, sequence++) +
          sseEvent("response.in_progress", { response: base() }, sequence++),
        ));
        return;
      }
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          let output: Array<Record<string, unknown>> = [];
          if (messageOpened) {
            controller.enqueue(encoder.encode(sseEvent("response.output_text.done", { item_id: `msg_${responseId}`, output_index: 0, content_index: 0, text }, sequence++)));
            const item = { id: `msg_${responseId}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [], logprobs: [] }] };
            controller.enqueue(encoder.encode(sseEvent("response.content_part.done", { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] }, sequence++)));
            controller.enqueue(encoder.encode(sseEvent("response.output_item.done", { output_index: 0, item }, sequence++)));
            output = [item];
          }
          controller.enqueue(encoder.encode(sseEvent("response.completed", { response: { ...base(), status: "completed", output, usage } }, sequence++)));
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        let emitted = "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          try {
            const chunk = JSON.parse(data) as Record<string, unknown>;
            if (typeof chunk.usage === "object" && chunk.usage !== null) usage = chunk.usage as Record<string, unknown>;
            const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
            const choice = typeof choices[0] === "object" && choices[0] !== null ? choices[0] as Record<string, unknown> : {};
            const delta = typeof choice.delta === "object" && choice.delta !== null ? choice.delta as Record<string, unknown> : {};
            if (typeof delta.content !== "string" || delta.content === "") continue;
            if (!messageOpened) {
              messageOpened = true;
              const item = { id: `msg_${responseId}`, type: "message", status: "in_progress", role: "assistant", content: [] };
              emitted += sseEvent("response.output_item.added", { output_index: 0, item }, sequence++);
              emitted += sseEvent("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [], logprobs: [] } }, sequence++);
            }
            if (text.length < MAX_TRANSLATED_RESPONSE_BYTES) text += delta.content;
            emitted += sseEvent("response.output_text.delta", { item_id: `msg_${responseId}`, output_index: 0, content_index: 0, delta: delta.content, logprobs: [] }, sequence++);
          } catch { /* malformed chunks do not alter downstream delivery */ }
        }
        if (emitted !== "") { controller.enqueue(encoder.encode(emitted)); return; }
      }
    },
    cancel(reason) { return reader.cancel(reason).catch(() => undefined); },
  }, new CountQueuingStrategy({ highWaterMark: 0 }));
}

export async function handleResponses(c: AppCtx, delegate: Delegate): Promise<Response> {
  const cfg = validateRouterEnv(c.env);
  if (!cfg.ok) throw new RouterError("router_config_error", "router environment misconfigured");
  if (!isApplicationJson(c.req.header("content-type") ?? "")) throw new RouterError("router_validation_failed", "content-type must be application/json");
  const raw = await readBodyCapped(c.req.raw, cfg.config.maxBodyBytes);
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; } catch { throw new RouterError("router_validation_failed", "request body is not valid JSON"); }
  const parsed = ResponsesRequestSchema.safeParse(value);
  if (!parsed.success) throw new RouterError("router_validation_failed", "request body failed schema validation", validationDetails(parsed.error));
  const headers = new Headers({ "content-type": "application/json", authorization: c.req.header("authorization") ?? "", "x-request-id": requestId(c) });
  const upstream = await delegate(new Request("https://router.internal/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(cleanUndefined(toChatBody(parsed.data))) }));
  if (!upstream.ok) return upstream;
  const responseHeaders = new Headers(upstream.headers);
  if (parsed.data.stream === true) {
    if (upstream.body === null) throw new RouterError("router_upstream_failure", "upstream response body missing");
    responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
    return new Response(translateChatStream(upstream.body as ReadableStream<Uint8Array>, `resp_${requestId(c)}`), { status: upstream.status, headers: responseHeaders });
  }
  const chatJson = await boundedJson(upstream);
  responseHeaders.set("content-type", "application/json");
  return new Response(JSON.stringify(responsesObject(chatJson, requestId(c))), { status: upstream.status, headers: responseHeaders });
}

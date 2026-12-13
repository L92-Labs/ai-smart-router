import { describe, expect, it } from "vitest";
import {
  anthropicChatRequest,
  chatCompletionFromAnthropic,
  handleAnthropicStreamEvent,
  parseSseBlock,
  translateAnthropicSseToChat,
} from "../../src/providers/anthropic-translate";

function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder();
    let out = "";
    const reader = stream.getReader();
    const pump = (): void => {
      reader.read().then(({ done, value }) => {
        if (done) {
          resolve(out);
          return;
        }
        out += decoder.decode(value, { stream: true });
        pump();
      }).catch(reject);
    };
    pump();
  });
}

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
}

function chunkData(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") continue;
    out.push(JSON.parse(data) as Record<string, unknown>);
  }
  return out;
}

describe("anthropicChatRequest", () => {
  it("extracts system messages and maps user/assistant turns", () => {
    const body = anthropicChatRequest(
      {
        model: "irrelevant",
        messages: [
          { role: "system", content: "Be terse." },
          { role: "system", content: "Use JSON." },
          { role: "user", content: "Hello" },
          { role: "assistant", content: "Hi" },
          { role: "user", content: "Bye" },
        ],
      },
      { nativeModel: "claude-opus-5-5", maxOutputTokensDefault: 1024 },
    );
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.system).toBe("Be terse.\n\nUse JSON.");
    expect(body.messages).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
      { role: "user", content: "Bye" },
    ]);
    expect(body.max_tokens).toBe(1024);
  });

  it("honors caller output caps within the catalog ceiling", () => {
    const body = anthropicChatRequest(
      { model: "x", messages: [{ role: "user", content: "hi" }], max_completion_tokens: 128 },
      { nativeModel: "claude-opus-5-5", maxOutputTokensDefault: 64_000 },
    );
    expect(body.max_tokens).toBe(128);
    const capped = anthropicChatRequest(
      { model: "x", messages: [{ role: "user", content: "hi" }], max_tokens: 500_000 },
      { nativeModel: "claude-opus-5-5", maxOutputTokensDefault: 64_000 },
    );
    expect(capped.max_tokens).toBe(64_000);
  });

  it("translates tool definitions, assistant tool_calls, and tool results", () => {
    const body = anthropicChatRequest(
      {
        model: "x",
        messages: [
          { role: "user", content: "weather in paris?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"paris"}' } },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: '{"temp":21}' },
        ],
        tools: [
          {
            type: "function",
            function: { name: "weather", description: "Get weather", parameters: { type: "object" } },
          },
        ],
        tool_choice: "auto",
      },
      { nativeModel: "claude-opus-5-5", maxOutputTokensDefault: 1024 },
    );
    expect(body.tools).toEqual([
      { name: "weather", description: "Get weather", input_schema: { type: "object" } },
    ]);
    expect(body.tool_choice).toEqual({ type: "auto" });
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[1].content).toEqual([
      { type: "tool_use", id: "call_1", name: "weather", input: { city: "paris" } },
    ]);
    expect(messages[2].content).toEqual([
      { type: "tool_result", tool_use_id: "call_1", content: '{"temp":21}' },
    ]);
  });

  it("maps tool_choice variants and drops tools on none", () => {
    const base = { model: "x", messages: [{ role: "user", content: "hi" }] };
    const tools = [
      { type: "function", function: { name: "f", parameters: { type: "object" } } },
    ];
    expect(
      anthropicChatRequest(
        { ...base, tools, tool_choice: "required" },
        { nativeModel: "m", maxOutputTokensDefault: 100 },
      ).tool_choice,
    ).toEqual({ type: "any" });
    expect(
      anthropicChatRequest(
        { ...base, tools, tool_choice: { type: "function", function: { name: "f" } } },
        { nativeModel: "m", maxOutputTokensDefault: 100 },
      ).tool_choice,
    ).toEqual({ type: "tool", name: "f" });
    const none = anthropicChatRequest(
      { ...base, tools, tool_choice: "none" },
      { nativeModel: "m", maxOutputTokensDefault: 100 },
    );
    expect(none.tools).toBeUndefined();
    expect(none.tool_choice).toBeUndefined();
  });

  it("maps stop and passthrough sampling controls", () => {
    const body = anthropicChatRequest(
      {
        model: "x",
        messages: [{ role: "user", content: "hi" }],
        temperature: 0.5,
        top_p: 0.9,
        stop: ["END"],
      },
      { nativeModel: "m", maxOutputTokensDefault: 100 },
    );
    expect(body.temperature).toBe(0.5);
    expect(body.top_p).toBe(0.9);
    expect(body.stop_sequences).toEqual(["END"]);
  });
});

describe("chatCompletionFromAnthropic", () => {
  it("maps text blocks, stop reasons, and usage", () => {
    const out = chatCompletionFromAnthropic(
      {
        id: "msg_1",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "Hello!" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      "anthropic/claude-opus-5.5",
    );
    expect(out.object).toBe("chat.completion");
    expect(out.model).toBe("anthropic/claude-opus-5.5");
    const choice = (out.choices as Array<Record<string, unknown>>)[0];
    expect(choice.finish_reason).toBe("stop");
    expect((choice.message as Record<string, unknown>).content).toBe("Hello!");
    expect(out.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  });

  it("maps tool_use blocks to tool_calls with stringified arguments", () => {
    const out = chatCompletionFromAnthropic(
      {
        id: "msg_2",
        content: [
          { type: "tool_use", id: "call_9", name: "weather", input: { city: "oslo" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 4, output_tokens: 6 },
      },
      "anthropic/claude-opus-5.5",
    );
    const choice = (out.choices as Array<Record<string, unknown>>)[0];
    expect(choice.finish_reason).toBe("tool_calls");
    expect((choice.message as Record<string, unknown>).tool_calls).toEqual([
      {
        id: "call_9",
        type: "function",
        function: { name: "weather", arguments: '{"city":"oslo"}' },
      },
    ]);
  });

  it("maps max_tokens and refusal stop reasons", () => {
    const length = chatCompletionFromAnthropic(
      { id: "m", content: [], stop_reason: "max_tokens", usage: {} },
      "m",
    );
    expect((length.choices as Array<Record<string, unknown>>)[0].finish_reason).toBe("length");
    const filter = chatCompletionFromAnthropic(
      { id: "m", content: [], stop_reason: "refusal", usage: {} },
      "m",
    );
    expect((filter.choices as Array<Record<string, unknown>>)[0].finish_reason).toBe(
      "content_filter",
    );
  });
});

describe("translateAnthropicSseToChat", () => {
  const OPEN = (id = "msg_s1"): string =>
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: { id, usage: { input_tokens: 7 } },
    })}\n\n`;

  it("translates a text stream into OpenAI chunks with usage and [DONE]", async () => {
    const frames = [
      OPEN(),
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"He"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"y"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const raw = await readAll(translateAnthropicSseToChat(sseStream(frames), "anthropic/claude-opus-5.5"));
    const chunks = chunkData(raw);
    expect(chunks.length).toBe(5);
    expect(chunks[0].object).toBe("chat.completion.chunk");
    expect((chunks[0].choices as Array<Record<string, unknown>>)[0].delta).toEqual({
      role: "assistant",
      content: "",
    });
    expect((chunks[1].choices as Array<Record<string, unknown>>)[0].delta).toEqual({ content: "He" });
    expect((chunks[2].choices as Array<Record<string, unknown>>)[0].delta).toEqual({ content: "y" });
    expect((chunks[3].choices as Array<Record<string, unknown>>)[0].finish_reason).toBe("stop");
    // include_usage convention: empty choices + usage, then [DONE].
    expect(chunks[4].choices).toEqual([]);
    expect(chunks[4].usage).toEqual({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 });
    expect(raw.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("streams tool_use blocks as indexed tool_calls deltas", async () => {
    const frames = [
      OPEN("msg_t"),
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_1","name":"weather"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"oslo\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const raw = await readAll(translateAnthropicSseToChat(sseStream(frames), "m"));
    const chunks = chunkData(raw);
    const first = (chunks[1].choices as Array<Record<string, unknown>>)[0].delta as Record<string, unknown>;
    expect(first.tool_calls).toEqual([
      { index: 0, id: "call_1", type: "function", function: { name: "weather", arguments: "" } },
    ]);
    const second = (chunks[2].choices as Array<Record<string, unknown>>)[0].delta as Record<string, unknown>;
    expect((second.tool_calls as Array<Record<string, unknown>>)[0].function).toEqual({
      arguments: '{"city":',
    });
    expect((chunks[4].choices as Array<Record<string, unknown>>)[0].finish_reason).toBe("tool_calls");
  });

  it("drops malformed provider JSON and unknown events without failing", async () => {
    const frames = [
      OPEN(),
      'event: content_block_delta\ndata: {not-json}\n\n',
      "event: ping\ndata: {}\n\n",
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const raw = await readAll(translateAnthropicSseToChat(sseStream(frames), "m"));
    const chunks = chunkData(raw);
    expect(chunks.some((c) => JSON.stringify(c).includes('"ok"'))).toBe(true);
    expect(raw.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("aborts the output stream on a provider error event", async () => {
    const frames = [
      OPEN(),
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    ];
    await expect(
      readAll(translateAnthropicSseToChat(sseStream(frames), "m")),
    ).rejects.toThrow(/router_upstream_failure/);
  });

  it("closes cleanly when upstream ends without message_stop", async () => {
    const frames = [
      OPEN(),
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
    ];
    const raw = await readAll(translateAnthropicSseToChat(sseStream(frames), "m"));
    expect(raw.endsWith("data: [DONE]\n\n")).toBe(true);
    const chunks = chunkData(raw);
    expect((chunks[chunks.length - 1].choices as Array<Record<string, unknown>>)[0].finish_reason).toBe("stop");
  });
});

describe("SSE parsing primitives", () => {
  it("parses event names and multi-line data", () => {
    const event = parseSseBlock("event: foo\ndata: 1\ndata: 2");
    expect(event).toEqual({ event: "foo", data: "1\n2" });
    expect(parseSseBlock("event: foo")).toBeNull();
  });

  it("ignores unknown typed events in the handler", () => {
    const result = handleAnthropicStreamEvent({ type: "safeguard_result" }, {
      id: "chatcmpl-1",
      created: 1,
      model: "m",
      finishReason: null,
      inputTokens: null,
      outputTokens: null,
      nextToolIndex: 0,
      toolIndexes: new Map(),
      finished: false,
    });
    expect(result.chunks).toEqual([]);
    expect(result.fatal).toBe(false);
  });
});

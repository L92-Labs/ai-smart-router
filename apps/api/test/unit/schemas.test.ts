import { describe, expect, it } from "vitest";
import { ChatCompletionRequestSchema } from "@ai-smart-router/shared";

const validBody = {
  model: "auto:balance",
  messages: [{ role: "user", content: "hello" }],
};

describe("chat completion schema", () => {
  it("accepts a minimal valid request", () => {
    const parsed = ChatCompletionRequestSchema.safeParse(validBody);
    expect(parsed.success).toBe(true);
  });

  it("accepts and tolerates caller reasoning controls (effort stays catalog-pinned)", () => {
    // Stock OpenAI SDK / OpenRouter clients attach these; the boundary
    // accepts them so aliases stay reachable, and never forwards them —
    // the catalog preset remains the only effort authority.
    const parsed = ChatCompletionRequestSchema.safeParse({
      ...validBody,
      reasoning_effort: "high",
      reasoning: { effort: "max", exclude: true },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts stream_options include_usage from coding agents", () => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        stream: true,
        stream_options: { include_usage: true },
      }).success,
    ).toBe(true);
    // strictObject: unknown keys inside stream_options still fail.
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        stream_options: { include_usage: true, unknown: 1 },
      }).success,
    ).toBe(false);
  });

  it("accepts caller reasoning controls and keeps the catalog preset authoritative (ADR-0041)", () => {
    // Native OpenAI effort + OpenRouter-style reasoning object both
    // parse; the boundary consumes them and buildForwardBody re-derives
    // the lane-native control from the catalog preset, so callers can
    // never change an alias's enforced effort.
    const parsed = ChatCompletionRequestSchema.safeParse({
      ...validBody,
      reasoning_effort: "high",
      reasoning: { effort: "low", max_tokens: 128 },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.reasoning_effort).toBe("high");
      expect(parsed.data.reasoning).toEqual({ effort: "low", max_tokens: 128 });
    }
  });

  it("accepts coding-agent tool surfaces (strict flag, rich keywords, absent parameters)", () => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        tools: [
          {
            type: "function",
            function: {
              name: "edit",
              description: "x".repeat(2000),
              strict: false,
              parameters: {
                type: "object",
                properties: {
                  oldString: { type: "string", minLength: 1, description: "old text" },
                  count: { type: "number", minimum: 0, exclusiveMinimum: 0, maximum: 10 },
                  mode: { type: "string", pattern: "^a|b$", format: "regex" },
                },
                required: ["oldString"],
                additionalProperties: false,
              },
            },
          },
          // No-arg tools omit parameters entirely.
          { type: "function", function: { name: "noop" } },
        ],
      }).success,
    ).toBe(true);
  });

  it("preserves previously accepted enum-heavy schemas (structural node accounting)", () => {
    // Regression (Codex review 2026-11-08): counting enum literals
    // against the node cap rejected a ~1.4 KB schema that always passed.
    const enumHeavy = {
      type: "function",
      function: {
        name: "enums",
        parameters: {
          type: "object",
          properties: Object.fromEntries(
            ["a", "b", "c", "d"].map((key) => [
              key,
              { type: "string", enum: Array.from({ length: 64 }, (_, i) => `v${i}`) },
            ]),
          ),
        },
      },
    };
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, tools: [enumHeavy] }).success,
    ).toBe(true);
  });

  it("preserves property-map-heavy schemas (container accounting)", () => {
    // Regression (Codex review 2026-11-08): counting `properties`
    // containers as nodes rejected a 64-property schema with nested
    // properties (193 real schema nodes counted as 258).
    const wide = {
      type: "function",
      function: {
        name: "wide",
        parameters: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 64 }, (_, i) => [
              `field_${i}`,
              {
                type: "object",
                properties: {
                  first: { type: "string" },
                  second: { type: "string" },
                },
                required: ["first"],
              },
            ]),
          ),
        },
      },
    };
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, tools: [wide] }).success,
    ).toBe(true);
  });

  it("rejects tool parameter schemas beyond structural limits", () => {
    const oversized = {
      type: "function",
      function: {
        name: "blob",
        parameters: {
          type: "object",
          properties: { pad: { description: "x".repeat(140_000) } },
        },
      },
    };
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, tools: [oversized] }).success,
    ).toBe(false);
    // UTF-16 length hides multi-byte content: ~60k CJK chars serialize
    // under the code-unit cap but exceed the UTF-8 byte cap.
    const cjkOversized = {
      type: "function",
      function: {
        name: "cjk",
        parameters: {
          type: "object",
          properties: { pad: { description: "漢".repeat(60_000) } },
        },
      },
    };
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, tools: [cjkOversized] }).success,
    ).toBe(false);
    // A small multi-byte schema still passes.
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        tools: [
          {
            type: "function",
            function: {
              name: "cjk_small",
              parameters: { type: "object", properties: { 問: { description: "漢" } } },
            },
          },
        ],
      }).success,
    ).toBe(true);
    // Depth beyond the tool-specific bound also fails.
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 17; i += 1) deep = { type: "object", properties: { nest: deep } };
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        tools: [{ type: "function", function: { name: "deep", parameters: deep } }],
      }).success,
    ).toBe(false);
  });

  it("accepts echoed reasoning_content on assistant messages", () => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            reasoning_content: "thinking about the tool call",
            tool_calls: [
              { id: "c1", type: "function", function: { name: "write", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "ok" },
        ],
      }).success,
    ).toBe(true);
  });

  it("accepts OpenAI/OpenRouter assistant echo residue (ADR-0044)", () => {
    // Live OpenRouter Sol tool reply shape: refusal/reasoning nulls,
    // annotations array, and tool_calls[].index. Coding agents echo them.
    // GPT-6.2 Sol via OpenCode also echoes reasoning_details (encrypted).
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            refusal: null,
            reasoning: null,
            annotations: [],
            tool_calls: [
              {
                index: 0,
                id: "call_abc",
                type: "function",
                function: { name: "ping", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_abc", name: "ping", content: "ok" },
          {
            role: "assistant",
            content: "done",
            reasoning: "brief plan",
            reasoning_details: [
              { type: "reasoning.summary", summary: "plan", format: "azure-openai-responses-v1", index: 0 },
              { type: "reasoning.encrypted", data: "gAAAAABr..." },
            ],
            refusal: null,
            annotations: [{ type: "url_citation", url: "https://example.com" }],
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("accepts router metadata and standard sampling params", () => {
    const parsed = ChatCompletionRequestSchema.safeParse({
      ...validBody,
      stream: true,
      temperature: 0.5,
      top_p: 0.9,
      max_tokens: 128,
      stop: ["\n\n"],
      seed: 7,
      user: "tester",
      router: { task: "structured-extraction", risk: "low", session_id: "s-1", cache: "skip", deadline_ms: 5000 },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts the portable auto alias with bounded routing controls", () => {
    const parsed = ChatCompletionRequestSchema.safeParse({
      model: "auto",
      messages: validBody.messages,
      router: {
        mode: "balance",
        complexity: "complex",
        quality_floor: 0.9,
        max_cost_microusd: 50_000,
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a mode override for non-portable model selectors", () => {
    expect(ChatCompletionRequestSchema.safeParse({
      ...validBody,
      router: { mode: "cost" },
    }).success).toBe(false);
  });

  it("rejects unknown top-level fields", () => {
    const parsed = ChatCompletionRequestSchema.safeParse({ ...validBody, unknown: true });
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown fields inside router metadata", () => {
    const parsed = ChatCompletionRequestSchema.safeParse({
      ...validBody,
      router: { project_id: "p1", evil: true },
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts bounded tool-call subset and rejects multimodal parts", () => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        tools: [
          {
            type: "function",
            function: {
              name: "lookup",
              parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
            },
          },
        ],
        tool_choice: { type: "function", function: { name: "lookup" } },
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            tool_calls: [
              { id: "call-1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } },
            ],
          },
          { role: "tool", tool_call_id: "call-1", content: "{}" },
        ],
      }).success,
    ).toBe(true);

    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        messages: [{ role: "assistant" }],
      }).success,
    ).toBe(false);
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }).success,
    ).toBe(false);
  });

  it("rejects inconsistent or duplicate tool selection", () => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        tool_choice: "required",
      }).success,
    ).toBe(false);

    const lookup = {
      type: "function" as const,
      function: { name: "lookup", parameters: { type: "object" } },
    };
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        tools: [lookup],
        tool_choice: { type: "function", function: { name: "missing" } },
      }).success,
    ).toBe(false);
    expect(
      ChatCompletionRequestSchema.safeParse({
        ...validBody,
        tools: [lookup, lookup],
      }).success,
    ).toBe(false);
  });

  it("rejects unbounded schema depth for tool parameters", () => {
    const deep = {
      type: "object",
      properties: {
        a: {
          type: "object",
          properties: {
            b: {
              type: "object",
              properties: {
                c: {
                  type: "object",
                  properties: {
                    d: {
                      type: "object",
                      properties: {
                        e: {
                          type: "object",
                          properties: {
                            f: {
                              type: "object",
                              properties: {
                                g: {
                                  type: "object",
                                  properties: { h: { type: "string" } },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const parsed = ChatCompletionRequestSchema.safeParse({
      ...validBody,
      tools: [{ type: "function", function: { name: "t", parameters: deep } }],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects empty message arrays and out-of-range values", () => {
    expect(ChatCompletionRequestSchema.safeParse({ ...validBody, messages: [] }).success).toBe(false);
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, temperature: 5 }).success,
    ).toBe(false);
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, max_tokens: -1 }).success,
    ).toBe(false);
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, router: { risk: "extreme" } }).success,
    ).toBe(false);
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, router: { deadline_ms: 0 } }).success,
    ).toBe(false);
    expect(ChatCompletionRequestSchema.safeParse({ model: "auto", messages: validBody.messages, router: { quality_floor: 2 } }).success).toBe(false);
    expect(ChatCompletionRequestSchema.safeParse({ model: "auto", messages: validBody.messages, router: { max_cost_microusd: -1 } }).success).toBe(false);
  });

  it("rejects supplying both max_tokens and max_completion_tokens (ambiguous cap bypass)", () => {
    const both = ChatCompletionRequestSchema.safeParse({
      ...validBody,
      max_tokens: 16,
      max_completion_tokens: 999_999,
    });
    expect(both.success).toBe(false);

    // Either field alone remains valid.
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, max_tokens: 16 }).success,
    ).toBe(true);
    expect(
      ChatCompletionRequestSchema.safeParse({ ...validBody, max_completion_tokens: 16 }).success,
    ).toBe(true);
  });

  it("rejects non-object bodies", () => {
    expect(ChatCompletionRequestSchema.safeParse("hello").success).toBe(false);
    expect(ChatCompletionRequestSchema.safeParse([validBody]).success).toBe(false);
  });
});

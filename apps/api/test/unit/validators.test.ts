import { describe, expect, it } from "vitest";
import { validateStructuredCompletion } from "../../src/validators/structured";

function completion(content: string): string {
  return JSON.stringify({
    id: "cmpl-1",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  });
}

describe("structured-output validation", () => {
  it("accepts a valid json_object completion", () => {
    const outcome = validateStructuredCompletion(completion('{"answer": 42}'), {
      type: "json_object",
    });
    expect(outcome).toEqual({ ok: true });
  });

  it("rejects content that is not a JSON object (arrays/scalars/garbage)", () => {
    for (const content of ['[1,2]', '"text"', "17", "null", "{not json", ""]) {
      const outcome = validateStructuredCompletion(completion(content), { type: "json_object" });
      expect(outcome.ok, JSON.stringify(content)).toBe(false);
      if (!outcome.ok) {
        expect(typeof outcome.reason).toBe("string");
      }
    }
  });

  it("rejects malformed completion bodies deterministically", () => {
    expect(validateStructuredCompletion("not json", { type: "json_object" })).toEqual({
      ok: false,
      reason: "body_not_json",
    });
    expect(validateStructuredCompletion("{}", { type: "json_object" })).toEqual({
      ok: false,
      reason: "shape",
    });
    expect(validateStructuredCompletion('{"choices": []}', { type: "json_object" })).toEqual({
      ok: false,
      reason: "shape",
    });
    expect(
      validateStructuredCompletion('{"choices": [{"message": {"content": 5}}]}', {
        type: "json_object",
      }),
    ).toEqual({ ok: false, reason: "shape" });
  });

  it("validates json_schema against the deterministic subset", () => {
    const schema = {
      type: "object" as const,
      properties: {
        name: { type: "string" as const },
        tags: { type: "array" as const, items: { type: "string" as const } },
        level: { enum: ["low", "high"] },
        meta: {
          type: "object" as const,
          required: ["origin"],
          properties: { origin: { type: "string" as const } },
          additionalProperties: false,
        },
      },
      required: ["name", "tags"],
    };
    const format = { type: "json_schema" as const, json_schema: { schema } };

    const ok = validateStructuredCompletion(
      completion(JSON.stringify({ name: "x", tags: ["a"], level: "low", meta: { origin: "test" } })),
      format,
    );
    expect(ok).toEqual({ ok: true });

    const cases: Array<[string, string]> = [
      // missing required
      [JSON.stringify({ tags: [] }), "schema"],
      // wrong type
      [JSON.stringify({ name: 5, tags: [] }), "schema"],
      // wrong item type
      [JSON.stringify({ name: "x", tags: [1] }), "schema"],
      // enum miss
      [JSON.stringify({ name: "x", tags: [], level: "medium" }), "schema"],
      // additional property on closed object
      [JSON.stringify({ name: "x", tags: [], meta: { origin: "t", extra: 1 } }), "schema"],
      // nested required miss
      [JSON.stringify({ name: "x", tags: [], meta: {} }), "schema"],
    ];
    for (const [content, reason] of cases) {
      const outcome = validateStructuredCompletion(completion(content), format);
      expect(outcome, content).toEqual({ ok: false, reason });
    }
  });

  it("is deterministic across repeated runs (property loop)", () => {
    const body = completion('{"a": 1}');
    const first = validateStructuredCompletion(body, { type: "json_object" });
    for (let i = 0; i < 25; i += 1) {
      expect(validateStructuredCompletion(body, { type: "json_object" })).toEqual(first);
    }
  });
});

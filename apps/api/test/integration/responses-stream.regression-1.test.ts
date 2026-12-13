import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeEnv, request, seedKey, seedProject, type TestHarness } from "../helpers";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  h = makeEnv();
});

describe("Responses stream lifecycle regressions", () => {
  // Regression: ISSUE-002 — reasoning-only upstream chunks produced an empty HTTP 200 body.
  // Found by /qa on 2026-08-31.
  // Report: .gstack/qa-reports/qa-report-workers-dev-2026-08-31.md
  it("completes the lifecycle when no visible text delta is emitted", async () => {
    await seedProject(h.d1, { id: "p-response-reasoning-only" });
    const key = await seedKey(h.d1, "p-response-reasoning-only");
    h.upstream.behavior = () => new Response(
      [
        'data: {"id":"chat-1","choices":[{"delta":{"role":"assistant","content":"","reasoning":"thinking"}}]}',
        "",
        'data: {"id":"chat-1","choices":[{"delta":{"role":"assistant","content":"","reasoning":""},"finish_reason":"length"}],"usage":{"prompt_tokens":8,"completion_tokens":64}}',
        "",
        "data: [DONE]",
        "",
      ].join("\n"),
      { headers: { "content-type": "text/event-stream" } },
    );

    const response = await request(h.env, "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "glm-5.3-flash",
        input: "hi",
        stream: true,
        router: { task: "general-generation", risk: "low" },
      }),
    });

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("event: response.created");
    expect(text).toContain("event: response.in_progress");
    expect(text).not.toContain("event: response.output_text.delta");
    expect(text).toContain("event: response.completed");
    expect(text).toContain('"status":"completed","output":[]');
    expect(text).toContain('"usage":{"prompt_tokens":8,"completion_tokens":64}');
  });
});

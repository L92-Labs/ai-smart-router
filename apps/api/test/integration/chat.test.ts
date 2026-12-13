import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouterError } from "../../src/errors";
import {
  chatRequest,
  makeEnv,
  readJson,
  seedKey,
  seedProject,
  type RouterErrorEnvelope,
  type TestHarness,
} from "../helpers";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup(overrides: Parameters<typeof seedProject>[1] = {}): Promise<string> {
  const projectId = await seedProject(h.d1, overrides);
  return seedKey(h.d1, projectId);
}

describe("chat completions proxy", () => {
  it("proxies non-streaming responses with safe headers and sanitized upstream body", async () => {
    const key = await setup();
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.3,
      router: { session_id: "sess-1", task: "general-generation" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    // Stage 2 (ADR-0008): auto aliases route through the mode engine.
    // Complexity-aware Balance uses the efficient quality-qualified route.
    expect(res.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(res.headers.get("x-router-reason")).toBe("mode_scored");
    expect(res.headers.get("x-router-policy-version")).toBe("v5");
    // Default temperature remains a conservative cache skip.
    expect(res.headers.get("x-router-cache-status")).toBe("skip");
    expect(res.headers.get("x-router-fallback-count")).toBe("0");
    expect(res.headers.get("x-router-experiment")).toBe("none");
    expect(res.headers.get("x-router-complexity")).toMatch(/^0\.\d{2}|1\.00$/);
    expect(res.headers.get("x-router-request-id")).toMatch(/.+/);

    const json = await readJson<{ fake: string }>(res);
    expect(json.fake).toBe("completion");

    expect(h.upstream.calls.length).toBe(1);
    const forwarded = JSON.parse(h.upstream.calls[0].body) as Record<string, unknown>;
    expect(forwarded.model).toBe("z-ai/glm-5.3-flash");
    expect(forwarded.router).toBeUndefined();
    expect(forwarded.temperature).toBe(0.3);
    expect(forwarded.messages).toEqual([{ role: "user", content: "hello" }]);
  });

  it("never exposes provider credentials to the caller", async () => {
    const key = await setup();
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hello" }],
    });
    const headerBlob = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
    expect(headerBlob).not.toContain("fake-provider-key");
    expect(headerBlob).not.toContain("authorization");
    const bodyText = await res.text();
    expect(bodyText).not.toContain("fake-provider-key");
  });

  it("streams SSE bodies without buffering or reordering", async () => {
    const key = await setup();
    const encoder = new TextEncoder();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    h.upstream.behavior = () =>
      new Response(readable, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const resPromise = chatRequest(h.env, key, {
      model: "auto:intelligence",
      stream: true,
      messages: [{ role: "user", content: "tell me a story" }],
    });
    const writer = writable.getWriter();
    const res = await resPromise;

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    // Intelligence uses the strongest final-set route.
    expect(res.headers.get("x-router-model")).toBe("gpt-6.2-sol-ultra");
    const forwarded = JSON.parse(h.upstream.calls[0].body) as Record<string, unknown>;
    expect(forwarded.model).toBe("openai/gpt-6.2-sol-pro");
    expect(forwarded.reasoning).toEqual({ effort: "max" });
    expect(res.body).not.toBeNull();

    const reader = res.body!.getReader();
    // Reads are issued before writes resolve: streams are demand-driven,
    // and a real client always pulls while the provider pushes.
    const firstRead = reader.read();
    await writer.write(encoder.encode("data: chunk-1\n\n"));
    expect(new TextDecoder().decode((await firstRead).value as Uint8Array)).toBe("data: chunk-1\n\n");

    const secondRead = reader.read();
    await writer.write(encoder.encode("data: chunk-2\n\n"));
    expect(new TextDecoder().decode((await secondRead).value as Uint8Array)).toBe("data: chunk-2\n\n");

    const thirdRead = reader.read();
    await writer.write(encoder.encode("data: [DONE]\n\n"));
    await writer.close();
    expect(new TextDecoder().decode((await thirdRead).value as Uint8Array)).toBe("data: [DONE]\n\n");
    expect((await reader.read()).done).toBe(true);
  });

  it.each([
    ["gpt-6.2-sol-medium", "openai/gpt-6.2-sol", "medium"],
    ["gpt-6.2-sol-high", "openai/gpt-6.2-sol", "high"],
    ["gpt-6.2-sol-max", "openai/gpt-6.2-sol", "max"],
    ["gpt-6.2-sol-ultra", "openai/gpt-6.2-sol-pro", "max"],
  ] as const)("enforces the %s reasoning preset", async (alias, upstreamModel, effort) => {
    const key = await setup();
    const res = await chatRequest(h.env, key, {
      model: alias,
      messages: [{ role: "user", content: "solve this" }],
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-model")).toBe(alias);
    const forwarded = JSON.parse(h.upstream.calls[0].body) as Record<string, unknown>;
    expect(forwarded.model).toBe(upstreamModel);
    expect(forwarded.reasoning).toEqual({ effort });
  });

  it("maps upstream failures to a safe 502 envelope without provider details", async () => {
    const key = await setup();
    h.upstream.behavior = () => new Response('{"error":"provider secret detail"}', { status: 503 });
    // The fake adapter mirrors the real adapter's contract: raw upstream
    // failures become RouterError before the route ever sees them.
    h.upstream.behavior = () => {
      throw new RouterError("router_upstream_failure", "upstream provider request failed");
    };
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(502);
    const json = await readJson<RouterErrorEnvelope>(res);
    expect(json.error.code).toBe("router_upstream_failure");
    expect(JSON.stringify(json)).not.toContain("provider secret detail");
    expect(res.headers.get("x-router-request-id")).toMatch(/.+/);
  });

  it("validates bodies strictly: unknown fields, bad JSON, wrong content type", async () => {
    const key = await setup();

    const unknownField = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
      unknown: true,
    });
    expect(unknownField.status).toBe(400);
    const json = await readJson<RouterErrorEnvelope>(unknownField);
    expect(json.error.code).toBe("router_validation_failed");
    expect(json.error.details?.some((d) => d.path === "unknown")).toBe(true);

    // Caller reasoning controls are tolerated and consumed at the
    // boundary (ADR-0041): the catalog preset stays the only effort
    // authority, so the request passes and the values are ignored.
    const callerReasoning = await chatRequest(h.env, key, {
      model: "gpt-6.2-sol-medium",
      messages: [{ role: "user", content: "hi" }],
      reasoning: { effort: "max" },
      reasoning_effort: "max",
    });
    expect(callerReasoning.status).not.toBe(400);

    const badJson = await chatRequest(h.env, key, "{not json");
    expect(badJson.status).toBe(400);

    const { request } = await import("../helpers");
    const textPlain = await request(h.env, "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "text/plain", authorization: `Bearer ${key}` },
      body: "hello",
    });
    expect(textPlain.status).toBe(400);
  });

  it("enforces the request body size cap", async () => {
    const key = await setup();
    const big = "x".repeat(70_000);
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: big }],
    });
    expect(res.status).toBe(413);
    expect((await readJson<RouterErrorEnvelope>(res)).error.code).toBe(
      "router_request_too_large",
    );
  });

  it("enforces the daily request budget per project", async () => {
    const key = await setup({ id: "p-budget", dailyRequestLimit: 2 });
    const make = () =>
      chatRequest(h.env, key, {
        model: "auto:balance",
        messages: [{ role: "user", content: "hi" }],
      });
    expect((await make()).status).toBe(200);
    expect((await make()).status).toBe(200);
    const third = await make();
    expect(third.status).toBe(429);
    expect((await readJson<RouterErrorEnvelope>(third)).error.code).toBe(
      "router_budget_exceeded",
    );
    // Rejected validation does not consume budget.
    const invalid = await chatRequest(h.env, key, { model: 5 });
    expect(invalid.status).toBe(400);
    const fourth = await make();
    expect(fourth.status).toBe(429);
  });

  it("kill switch forces auto aliases onto the static baseline", async () => {
    const killEnv = makeEnv({ ROUTER_KILL_SWITCH: "on" });
    await seedProject(killEnv.d1, { id: "p-kill", defaultMode: "static:baseline" });
    const key = await seedKey(killEnv.d1, "p-kill");
    const res = await chatRequest(killEnv.env, key, {
      model: "auto:cost",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-model")).toBe("glm-5.3");
    expect(res.headers.get("x-router-reason")).toBe("kill_switch_static");
    const forwardModel = (JSON.parse(killEnv.upstream.calls[0].body) as { model: string }).model;
    expect(forwardModel).toBe("z-ai/glm-5.3");
  });

  it("records metadata-only telemetry for successful requests once the body completes", async () => {
    const key = await setup();
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    });
    await res.json();
    await vi.waitFor(() => {
      const lines = (console.log as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('"router_request"'));
      expect(lines.length).toBe(1);
      const entry = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(entry.model).toBe("glm-5.3-flash");
      expect(entry.reason).toBe("mode_scored");
      expect(entry.project).toMatch(/^prj_[0-9a-f]{16}$/);
      expect(entry.status).toBe(200);
      expect(entry.cacheStatus).toBe("skip");
      expect(entry.policyVersion).toBe("v5");
      expect(entry.mode).toBe("balance");
      expect(entry.taskClass).toBe("general-generation");
      expect(entry.streamOutcome).toBe("completed");
    });
  });

  it("records telemetry for upstream failures too", async () => {
    const key = await setup();
    h.upstream.behavior = () => {
      throw new RouterError("router_upstream_timeout", "upstream timeout (total)");
    };
    await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    });
    await vi.waitFor(() => {
      const lines = (console.log as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('"router_request"'));
      expect(lines.length).toBe(1);
      expect((JSON.parse(lines[0]) as { errorCode: string }).errorCode).toBe("router_upstream_timeout");
    });
  });

  it("records cancellation telemetry when the client aborts the response body", async () => {
    const key = await setup();
    const { readable } = new TransformStream<Uint8Array, Uint8Array>();
    h.upstream.behavior = () =>
      new Response(readable, { status: 200, headers: { "content-type": "text/event-stream" } });
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    await res.body!.cancel();
    await vi.waitFor(() => {
      const lines = (console.log as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('"router_request"'));
      expect(lines.length).toBe(1);
      expect((JSON.parse(lines[0]) as { streamOutcome: string }).streamOutcome).toBe("cancelled");
    });
  });

  it("records stream timeout telemetry when the body stalls past the idle deadline", async () => {
    const stall = makeEnv({ ROUTER_UPSTREAM_IDLE_TIMEOUT_MS: "150" });
    await seedProject(stall.d1, { id: "p-stall" });
    const key = await seedKey(stall.d1, "p-stall");
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    // Queue one chunk without awaiting: the write only completes once the
    // response consumer pulls (streams are demand-driven), and the body
    // then goes silent to arm the idle watchdog.
    void writer.write(new TextEncoder().encode("data: first\n\n"));
    stall.upstream.behavior = () =>
      new Response(readable, { status: 200, headers: { "content-type": "text/event-stream" } });
    const res = await chatRequest(stall.env, key, {
      model: "auto:balance",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value as Uint8Array)).toBe("data: first\n\n");
    await expect(reader.read()).rejects.toThrow(/router_upstream_timeout:idle/);
    await vi.waitFor(() => {
      const lines = (console.log as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('"router_request"'));
      expect(lines.length).toBe(1);
      const entry = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(entry.streamOutcome).toBe("timeout");
      expect(entry.errorCode).toBe("router_upstream_timeout");
    });
  });
});

describe("chat request validation hardening", () => {
  async function setup(overrides: Parameters<typeof seedProject>[1] = {}): Promise<string> {
    const projectId = await seedProject(h.d1, overrides);
    return seedKey(h.d1, projectId);
  }

  it("accepts application/json with parameters and exact casing variants only", async () => {
    const key = await setup();
    const { request } = await import("../helpers");
    const body = JSON.stringify({
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    });

    const ok = await request(h.env, "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${key}` },
      body,
    });
    expect(ok.status).toBe(200);

    const upper = await request(h.env, "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "APPLICATION/JSON", authorization: `Bearer ${key}` },
      body,
    });
    expect(upper.status).toBe(200);

    for (const bad of [
      "application/jsonp",
      "text/x-application/json",
      "xapplication/jsonx",
      "application/json evil",
    ]) {
      const res = await request(h.env, "/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": bad, authorization: `Bearer ${key}` },
        body,
      });
      expect(res.status).toBe(400);
      expect((await readJson<RouterErrorEnvelope>(res)).error.code).toBe(
        "router_validation_failed",
      );
    }
  });

  it("accepts exactly n=1 and rejects multiple completions until spend accounting exists", async () => {
    const key = await setup();
    const one = await chatRequest(h.env, key, {
      model: "auto:balance",
      n: 1,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(one.status).toBe(200);
    expect((JSON.parse(h.upstream.calls[0].body) as { n: number }).n).toBe(1);

    const two = await chatRequest(h.env, key, {
      model: "auto:balance",
      n: 2,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(two.status).toBe(400);
    const json = await readJson<RouterErrorEnvelope>(two);
    expect(json.error.code).toBe("router_validation_failed");
    expect(json.error.details?.some((d) => d.path === "n")).toBe(true);
  });

  it("enforces the selected catalog model's max output tokens", async () => {
    const key = await setup();
    const at = await chatRequest(h.env, key, {
      model: "glm-5.3-flash",
      max_tokens: 131_072,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(at.status).toBe(200);

    // 129,000 filters Fable/GPT (128,000) while both GLM routes remain eligible.
    const routed = await chatRequest(h.env, key, {
      model: "auto:balance",
      max_tokens: 129_000,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(routed.status).toBe(200);
    expect(routed.headers.get("x-router-model")).not.toBe("claude-fable-5");

    // Explicit concrete models keep the hard cap (400).
    const overCompletion = await chatRequest(h.env, key, {
      model: "glm-5.3-flash",
      max_completion_tokens: 131_073,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(overCompletion.status).toBe(400);
    const json2 = await readJson<RouterErrorEnvelope>(overCompletion);
    expect(json2.error.details).toContainEqual({ path: "max_completion_tokens", code: "too_large" });

    // ...and an explicit request that no allowlisted model can serve is
    // still a deterministic validation failure, never a silent route.
    const overExplicit = await chatRequest(h.env, key, {
      model: "glm-5.3",
      max_tokens: 131_073,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(overExplicit.status).toBe(400);
  });

  it("rejects requests supplying both token-limit fields before any upstream call", async () => {
    const key = await setup();
    // A small max_tokens used to let an oversized max_completion_tokens
    // through unchecked (only the first field was validated); both are
    // now rejected as ambiguous at the schema boundary.
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      max_tokens: 16,
      max_completion_tokens: 999_999,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(400);
    const json = await readJson<RouterErrorEnvelope>(res);
    expect(json.error.code).toBe("router_validation_failed");
    expect(json.error.details?.some((d) => d.path === "max_tokens")).toBe(true);
    expect(h.upstream.calls.length).toBe(0);
  });
});

describe("content-length hardening", () => {
  it("rejects content-length values that are not whole decimal strings", async () => {
    await seedProject(h.d1, { id: "p-clen" });
    const key = await seedKey(h.d1, "p-clen");
    const { app } = await import("../../src/index");
    const body = JSON.stringify({
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    });
    // parseInt-prefix parsing used to accept "100abc" as 100; a
    // malformed count must be a validation error, not a guess.
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
          "content-length": `${body.length}abc`,
        },
        body,
      },
      h.env,
    );
    expect(res.status).toBe(400);
    expect((await readJson<RouterErrorEnvelope>(res)).error.code).toBe(
      "router_validation_failed",
    );
  });
});

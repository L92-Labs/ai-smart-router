import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatRequest,
  makeEnv,
  readJson,
  request,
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

describe("misc v1 surface", () => {
  it("lists allowlisted models in OpenAI shape", async () => {
    await seedProject(h.d1, { id: "p-models", allowlist: ["glm-5.3-flash"] });
    const key = await seedKey(h.d1, "p-models");
    const res = await request(h.env, "/v1/models", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(res.status).toBe(200);
    const json = await readJson<{ object: string; data: Array<{ id: string }> }>(res);
    expect(json.object).toBe("list");
    expect(json.data).toHaveLength(1);
    expect(json.data[0]).toMatchObject({
      id: "glm-5.3-flash",
      object: "model",
      owned_by: "ai-smart-router",
    });
    expect(res.headers.get("x-router-policy-version")).toBe("v5");
  });

  it("requires auth on /v1/models", async () => {
    const res = await request(h.env, "/v1/models");
    expect(res.status).toBe(401);
  });

  it("serves the strict Responses compatibility surface through the full router", async () => {
    await seedProject(h.d1, { id: "p-stubs" });
    const key = await seedKey(h.d1, "p-stubs");
    h.upstream.behavior = () => new Response(JSON.stringify({
      id: "chatcmpl-responses-1",
      object: "chat.completion",
      created: 123,
      model: "z-ai/glm-5.3",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "hello" } }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }), { headers: { "content-type": "application/json" } });

    const responses = await request(h.env, "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "auto:balance", input: "hi" }),
    });
    expect(responses.status).toBe(200);
    expect(await readJson<Record<string, unknown>>(responses)).toMatchObject({
      id: "resp_responses-1",
      object: "response",
      status: "completed",
      model: "z-ai/glm-5.3",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }],
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    });
    expect(h.upstream.calls).toHaveLength(1);
    expect(JSON.parse(h.upstream.calls[0].body)).toMatchObject({
      model: "z-ai/glm-5.3-flash",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("streams Responses lifecycle and text delta events", async () => {
    await seedProject(h.d1, { id: "p-response-stream" });
    const key = await seedKey(h.d1, "p-response-stream");
    h.upstream.behavior = () => new Response(
      'data: {"id":"chat-1","choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"id":"chat-1","choices":[{"delta":{"content":"lo"}}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
    const response = await request(h.env, "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "auto:balance", input: "hi", stream: true }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("event: response.created");
    expect(text).toContain('"type":"response.output_text.delta"');
    expect(text).toContain('"delta":"Hel"');
    expect(text).toContain('"delta":"lo"');
    expect(text).toContain("event: response.completed");
  });

  it("rejects unsupported Responses fields instead of dropping semantics", async () => {
    await seedProject(h.d1, { id: "p-response-strict" });
    const key = await seedKey(h.d1, "p-response-strict");
    const response = await request(h.env, "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "auto:balance", input: "hi", previous_response_id: "resp-x" }),
    });
    expect(response.status).toBe(400);
    expect((await readJson<RouterErrorEnvelope>(response)).error.code).toBe("router_validation_failed");
  });

  it("feedback is implemented in Stage 4: inference keys are denied by role", async () => {
    await seedProject(h.d1, { id: "p-stubs" });
    const key = await seedKey(h.d1, "p-stubs");
    const feedback = await request(h.env, "/v1/router/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        request_id: "req-x",
        signal_type: "thumbs",
        reward: 1,
        validator_version: "v1",
      }),
    });
    expect(feedback.status).toBe(403);
    expect((await readJson<RouterErrorEnvelope>(feedback)).error.code).toBe(
      "router_policy_denied",
    );
  });

  it("readyz probes KV, R2, and D1", async () => {
    const res = await request(h.env, "/readyz");
    expect(res.status).toBe(200);
    const json = await readJson<{ ok: boolean; probes: Array<{ name: string }> }>(res);
    expect(json.ok).toBe(true);
    expect(json.probes.map((p) => p.name).sort()).toEqual(["d1", "kv", "r2"]);
  });

  it("healthz stays dependency-free", async () => {
    const res = await request(h.env, "/healthz");
    expect(res.status).toBe(200);
  });

  it("misconfigured router env fails closed with router_config_error", async () => {
    const broken = makeEnv({ CF_GATEWAY_ID: "bad gateway id" });
    await seedProject(broken.d1, { id: "p-broken" });
    const key = await seedKey(broken.d1, "p-broken");
    const res = await chatRequest(broken.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(503);
    expect((await readJson<RouterErrorEnvelope>(res)).error.code).toBe(
      "router_config_error",
    );
    expect(broken.upstream.calls.length).toBe(0);
  });

  it("role enforcement: feedback-role keys cannot call inference endpoints", async () => {
    await seedProject(h.d1, { id: "p-roles" });
    const feedbackKey = await seedKey(h.d1, "p-roles", { role: "feedback" });
    const res = await chatRequest(h.env, feedbackKey, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(403);
    expect((await readJson<RouterErrorEnvelope>(res)).error.code).toBe(
      "router_policy_denied",
    );
  });
});

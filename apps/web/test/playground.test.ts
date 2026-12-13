import { describe, expect, it } from "vitest";
import { parseChatMarkdown, parseInline } from "../app/lib/chat-markdown";
import {
  buildPlaygroundRequest,
  createSseParser,
  groupModelsByPool,
  interpretCompletionJson,
  interpretStreamPayload,
  parseErrorResponse,
  parseModelsResponse,
  readRouterMeta,
} from "../app/lib/playground";
import { proxyTarget } from "../src/index";

describe("playground request builder", () => {
  const turns = [
    { role: "user" as const, content: "hi" },
    { role: "assistant" as const, content: "", failed: true },
    { role: "assistant" as const, content: "partial reply" },
    { role: "user" as const, content: "next" },
  ];

  it("sends auto with posture and optional profile", () => {
    const body = buildPlaygroundRequest({ target: { kind: "auto", mode: "cost" }, profile: "zai-first", system: "Be brief.", turns });
    expect(body).toEqual({
      model: "auto",
      stream: true,
      router: { mode: "cost", profile: "zai-first" },
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
        { role: "assistant", content: "partial reply" },
        { role: "user", content: "next" },
      ],
    });
  });

  it("scopes auto to a named pool", () => {
    const body = buildPlaygroundRequest({ target: { kind: "pool", pool: "glm", mode: "intelligence" }, profile: null, system: "  ", turns: turns.slice(0, 1) });
    expect(body.model).toBe("auto");
    expect(body.router).toEqual({ mode: "intelligence", pool: "glm" });
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("never sends router.mode with an explicit alias", () => {
    const body = buildPlaygroundRequest({ target: { kind: "model", alias: "glm-5.3-flash" }, profile: null, system: "", turns: turns.slice(0, 1), temperature: 3, maxTokens: 256 });
    expect(body.model).toBe("glm-5.3-flash");
    expect(body.router).toBeUndefined();
    expect(body.temperature).toBe(2);
    expect(body.max_tokens).toBe(256);
  });

  it("drops invalid sampling values", () => {
    const body = buildPlaygroundRequest({ target: { kind: "auto", mode: "balance" }, profile: "", system: "", turns: turns.slice(0, 1), temperature: Number.NaN, maxTokens: 1.5 });
    expect(body.temperature).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.router).toEqual({ mode: "balance" });
  });
});

describe("models discovery", () => {
  it("parses data + pools and groups aliases by pool", () => {
    const catalog = parseModelsResponse({
      object: "list",
      data: [{ id: "glm-5.3-flash" }, { id: "glm-5.3" }, { id: "gpt-6-luna" }, { id: "solo-model" }, { nope: true }],
      pools: [
        { id: "glm", label: "GLM", models: ["glm-5.3-flash", "glm-5.3"], baseline: "glm-5.3" },
        { id: "openai", label: "OpenAI", models: ["gpt-6-luna"], baseline: null },
        { id: "anthropic", label: "Anthropic", models: [], baseline: null },
      ],
    });
    expect(catalog?.models).toEqual(["glm-5.3-flash", "glm-5.3", "gpt-6-luna", "solo-model"]);
    expect(catalog?.pools.map((pool) => pool.id)).toEqual(["glm", "openai", "anthropic"]);
    expect(groupModelsByPool(catalog!)).toEqual([
      { label: "GLM", models: ["glm-5.3-flash", "glm-5.3"] },
      { label: "OpenAI", models: ["gpt-6-luna"] },
      { label: "Other", models: ["solo-model"] },
    ]);
  });

  it("rejects malformed bodies and tolerates a missing pools array", () => {
    expect(parseModelsResponse(null)).toBeNull();
    expect(parseModelsResponse({ data: "x" })).toBeNull();
    expect(parseModelsResponse({ data: [{ id: "a" }] })).toEqual({ models: ["a"], pools: [] });
  });
});

describe("SSE decoding", () => {
  it("reassembles events split across chunks and ignores comments", () => {
    const parser = createSseParser();
    expect(parser.push(": keep-alive\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"Hel")).toEqual([]);
    expect(parser.push("lo\"}}]}\n\ndata: [DONE]\r\n\r\n")).toEqual(['{"choices":[{"delta":{"content":"Hello"}}]}', "[DONE]"]);
    expect(parser.push("data: tail")).toEqual([]);
    expect(parser.flush()).toEqual(["tail"]);
  });

  it("interprets deltas, finish, usage, errors, and done", () => {
    expect(interpretStreamPayload("[DONE]")).toEqual({ kind: "done" });
    expect(interpretStreamPayload('{"choices":[{"delta":{"content":"x"},"finish_reason":null}]}')).toEqual({ kind: "delta", content: "x", finishReason: null, usage: null });
    expect(interpretStreamPayload('{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":5}}')).toEqual({
      kind: "delta", content: "", finishReason: "stop", usage: { promptTokens: 3, completionTokens: 5 },
    });
    expect(interpretStreamPayload('{"error":{"code":429,"message":"rate limited"}}')).toEqual({ kind: "error", code: "429", message: "rate limited" });
    expect(interpretStreamPayload('{"choices":[{"delta":{"role":"assistant"}}]}')).toEqual({ kind: "ignore" });
    expect(interpretStreamPayload("not json")).toEqual({ kind: "ignore" });
  });

  it("reads buffered chat.completion bodies", () => {
    expect(interpretCompletionJson({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })).toEqual({ content: "ok", finishReason: "stop", usage: null });
    expect(interpretCompletionJson({})).toBeNull();
  });
});

describe("router metadata and errors", () => {
  it("maps x-router-* headers and treats none as absent", () => {
    const headers = new Headers({
      "x-router-request-id": "req_1",
      "x-router-model": "glm-5.3-flash",
      "x-router-lane": "zai",
      "x-router-pool": "glm",
      "x-router-profile": "none",
      "x-router-policy-version": "v2",
      "x-router-cache-status": "skip",
      "x-router-fallback-count": "1",
      "x-router-mode": "balance",
      "x-router-jev": "skipped",
    });
    const meta = readRouterMeta(headers);
    expect(meta).toMatchObject({ requestId: "req_1", model: "glm-5.3-flash", lane: "zai", pool: "glm", profile: null, policyVersion: "v2", cacheStatus: "skip", fallbackCount: 1, mode: "balance", jev: null, experiment: null });
  });

  it("parses the RouterError envelope and the dashboard envelope", () => {
    expect(parseErrorResponse(400, JSON.stringify({ error: { type: "router_error", code: "router_validation_failed", message: "unknown routing profile", request_id: "req_9" } }), null)).toEqual({
      status: 400, code: "router_validation_failed", message: "unknown routing profile", requestId: "req_9",
    });
    expect(parseErrorResponse(403, JSON.stringify({ ok: false, error: { code: "project_access_denied", message: "denied" } }), "req_h")).toEqual({
      status: 403, code: "project_access_denied", message: "denied", requestId: "req_h",
    });
    expect(parseErrorResponse(502, "<html>bad gateway</html>", null)).toEqual({ status: 502, code: "http_502", message: "Request failed with HTTP 502", requestId: null });
  });
});

describe("safe chat markdown", () => {
  it("parses code fences, lists, headings, and inline marks without HTML", () => {
    const blocks = parseChatMarkdown("# Title\nSome **bold** and `code`.\n\n- a\n- b\n1. one\n```ts\nconst x = '<script>';\n```\n<img src=x onerror=alert(1)>");
    expect(blocks).toEqual([
      { kind: "heading", inline: [{ kind: "text", text: "Title" }] },
      { kind: "paragraph", lines: [[{ kind: "text", text: "Some " }, { kind: "strong", text: "bold" }, { kind: "text", text: " and " }, { kind: "code", text: "code" }, { kind: "text", text: "." }]] },
      { kind: "list", ordered: false, items: [[{ kind: "text", text: "a" }], [{ kind: "text", text: "b" }]] },
      { kind: "list", ordered: true, items: [[{ kind: "text", text: "one" }]] },
      { kind: "code", lang: "ts", text: "const x = '<script>';" },
      { kind: "paragraph", lines: [[{ kind: "text", text: "<img src=x onerror=alert(1)>" }]] },
    ]);
  });

  it("renders an unclosed fence (mid-stream) as code", () => {
    expect(parseChatMarkdown("```\npartial")).toEqual([{ kind: "code", lang: null, text: "partial" }]);
    expect(parseInline("plain")).toEqual([{ kind: "text", text: "plain" }]);
  });
});

describe("dashboard proxy allowlist", () => {
  it("forwards Playground endpoints to the private API binding", () => {
    expect(proxyTarget("/api/projects/demo/chat/completions")).toEqual({ projectId: "demo", pathname: "/v1/chat/completions" });
    expect(proxyTarget("/api/projects/demo/models")).toEqual({ projectId: "demo", pathname: "/v1/models" });
    expect(proxyTarget("/api/projects/demo/admin/summary")).toEqual({ projectId: "demo", pathname: "/v1/admin/summary" });
  });

  it("keeps every other path closed", () => {
    expect(proxyTarget("/api/projects/demo/responses")).toBeNull();
    expect(proxyTarget("/api/projects/demo/models/extra")).toBeNull();
    expect(proxyTarget("/api/projects/demo/chat/completions/x")).toBeNull();
    expect(proxyTarget("/api/projects/demo/chat")).toBeNull();
  });
});

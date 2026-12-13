import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpstreamCallError } from "../../src/providers/types";
import { DEFAULT_POLICY, validatePolicyDocument } from "../../src/routing/policy";
import { policyDocHash } from "../../src/policy/loader";
import { MAX_VALIDATION_BUFFER_BYTES } from "../../src/validators/structured";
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

function completion(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "cmpl-1",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    }),
    { headers: { "content-type": "application/json", "content-length": String(content.length + 90) } },
  );
}

function oversizedCompletionStream(
  declaredLength: string,
  onCancel: () => void,
): Response {
  const chunkBytes = 64 * 1024;
  const chunks = Math.floor(MAX_VALIDATION_BUFFER_BYTES / chunkBytes) + 1;
  let emitted = 0;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (emitted >= chunks) {
            controller.close();
            return;
          }
          emitted += 1;
          controller.enqueue(new Uint8Array(chunkBytes));
        },
        cancel() {
          onCancel();
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    ),
    {
      headers: {
        "content-type": "application/json",
        "content-length": declaredLength,
      },
    },
  );
}

describe("Stage 2: routing modes and bounded fallback", () => {
  it("routes modes deterministically from the default policy", async () => {
    const projectId = await seedProject(h.d1, { id: "p-modes" });
    const key = await seedKey(h.d1, projectId);

    const balance = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(balance.status).toBe(200);
    expect(balance.headers.get("x-router-model")).toBe("glm-5.3-flash");

    const intelligence = await chatRequest(h.env, key, {
      model: "auto:intelligence",
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(intelligence.status).toBe(200);
    expect(intelligence.headers.get("x-router-model")).toBe("gpt-6.2-sol-ultra");

    const cost = await chatRequest(h.env, key, {
      model: "auto:cost",
      temperature: 0.3,
      router: { task: "code-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(cost.status).toBe(200);
    // Flash is below the code-generation floor; cost mode chooses the
    // cheapest acceptable premium model.
    expect(cost.headers.get("x-router-model")).toBe("glm-5.3");
  });

  it("routes the portable auto alias with per-request posture and constraints", async () => {
    const projectId = await seedProject(h.d1, { id: "p-portable-auto" });
    const key = await seedKey(h.d1, projectId);

    const response = await chatRequest(h.env, key, {
      model: "auto",
      temperature: 0.3,
      router: {
        mode: "cost",
        task: "general-generation",
        complexity: "complex",
        quality_floor: 0.9,
        max_cost_microusd: 10_000,
      },
      messages: [{ role: "user", content: "hi" }],
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3");
    expect(response.headers.get("x-router-complexity")).toBe("0.90");
    expect(response.headers.get("x-router-complexity-band")).toBe("frontier");
    expect(response.headers.get("x-router-mode")).toBe("cost");
    expect(response.headers.get("x-router-task")).toBe("general-generation");
    expect(response.headers.get("x-router-task-subtype")).toBe("caller-declared");
    expect(response.headers.get("x-router-classifier")).toBe("caller:1.00");
    const forwarded = JSON.parse(h.upstream.calls[0].body) as Record<string, unknown>;
    expect(forwarded.router).toBeUndefined();
  });

  it("falls back to another model after an upstream 429 before commit", async () => {
    const projectId = await seedProject(h.d1, { id: "p-fallback" });
    const key = await seedKey(h.d1, projectId);
    let call = 0;
    h.upstream.behavior = () => {
      call += 1;
      if (call === 1) {
        throw new UpstreamCallError("router_upstream_failure", "retry", {
          upstreamStatus: 429,
          retryable: true,
        });
      }
      return new Response(JSON.stringify({ ok: true, attempt: call }), {
        headers: { "content-type": "application/json" },
      });
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(call).toBe(2);
    expect(res.headers.get("x-router-fallback-count")).toBe("1");
    expect(res.headers.get("x-router-reason")).toBe("fallback_used");
  });

  it("never falls back on non-retryable upstream failures", async () => {
    const projectId = await seedProject(h.d1, { id: "p-no-fallback" });
    const key = await seedKey(h.d1, projectId);
    let call = 0;
    h.upstream.behavior = () => {
      call += 1;
      throw new UpstreamCallError("router_upstream_failure", "fatal", {
        upstreamStatus: 401,
        retryable: false,
      });
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(502);
    expect(call).toBe(1);
  });

  it("does not switch models after a streaming response commits", async () => {
    const projectId = await seedProject(h.d1, { id: "p-stream-commit" });
    const key = await seedKey(h.d1, projectId);
    let calls = 0;
    h.upstream.behavior = () => {
      calls += 1;
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("data: first\n\n"));
            // no close: client-side next read times out in watchdog path
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      stream: true,
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value as Uint8Array)).toBe("data: first\n\n");
    await expect(reader.read()).rejects.toThrow(/router_upstream_timeout:idle/);
    expect(calls).toBe(1);
  });
});

describe("Stage 2: cache and affinity security", () => {
  it("derives cache controls safely and skips when ROUTER_DERIVATION_KEY is missing", async () => {
    const projectId = await seedProject(h.d1, { id: "p-cache" });
    const key = await seedKey(h.d1, projectId);

    const eligible = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0,
      seed: 7,
      router: { task: "classification" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(eligible.status).toBe(200);
    expect(eligible.headers.get("x-router-cache-status")).toBe("eligible");
    expect(h.upstream.calls[0]?.cacheControl?.mode).toBe("cache");
    if (h.upstream.calls[0]?.cacheControl?.mode === "cache") {
      expect(h.upstream.calls[0].cacheControl.ttlSeconds).toBeGreaterThanOrEqual(60);
      expect(h.upstream.calls[0].cacheControl.cacheKey).toMatch(/^[0-9a-f]{48}$/);
    }

    const noKey = makeEnv({ ROUTER_DERIVATION_KEY: "" });
    await seedProject(noKey.d1, { id: "p-cache-no-key" });
    const key2 = await seedKey(noKey.d1, "p-cache-no-key");
    const skipped = await chatRequest(noKey.env, key2, {
      model: "auto:balance",
      temperature: 0,
      seed: 7,
      router: { task: "classification" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(skipped.status).toBe(200);
    expect(skipped.headers.get("x-router-cache-status")).toBe("skip");
    expect(noKey.upstream.calls[0]?.cacheControl).toEqual({ mode: "skip" });
  });

  it("stores affinity with opaque keys and never raw session ids", async () => {
    const projectId = await seedProject(h.d1, { id: "p-aff" });
    const key = await seedKey(h.d1, projectId);
    const session = "opaque-client-session-123";

    const first = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "classification", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(first.status).toBe(200);

    const entries = [...h.kv.rawEntries().entries()];
    const affinity = entries.find(([k]) => k.startsWith("affinity|v1|"));
    expect(affinity).toBeDefined();
    if (affinity !== undefined) {
      expect(affinity[0]).not.toContain(session);
      expect(affinity[1].value).not.toContain(session);
    }
  });

  it("ignores affinity when capability/risk rules no longer allow the stored route", async () => {
    const projectId = await seedProject(h.d1, { id: "p-aff-ignored" });
    const key = await seedKey(h.d1, projectId);
    const session = "sess-risk-change";

    const first = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "classification", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("x-router-model")).toBe("glm-5.3-flash");

    const second = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "mystery-unknown-task", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(second.status).toBe(200);
    // Unknown task => high risk by policy default; Flash is ineligible.
    expect(second.headers.get("x-router-model")).not.toBe("glm-5.3-flash");
    expect(second.headers.get("x-router-reason")).toBe("mode_scored");
  });

  it("reuses same-session affinity when route remains eligible", async () => {
    const projectId = await seedProject(h.d1, { id: "p-aff-hit" });
    const key = await seedKey(h.d1, projectId);
    const session = "sess-aff-hit";

    const first = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(first.status).toBe(200);

    const second = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(second.status).toBe(200);
    expect(second.headers.get("x-router-reason")).toBe("affinity_reuse");
    expect(second.headers.get("x-router-model")).toBe(first.headers.get("x-router-model"));
  });

  it("escalates a harder follow-up even when its prior model remains eligible", async () => {
    const projectId = await seedProject(h.d1, { id: "p-aff-complexity" });
    const key = await seedKey(h.d1, projectId);
    const router = { task: "general-generation", session_id: "sess-growing-work" };
    const first = await chatRequest(h.env, key, {
      model: "auto:balance", router: { ...router, complexity: "simple" },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(first.headers.get("x-router-model")).toBe("glm-5.3-flash");
    const second = await chatRequest(h.env, key, {
      model: "auto:balance", router: { ...router, complexity: "complex" },
      messages: [{ role: "user", content: "Design a complex system" }],
    });
    expect(second.status).toBe(200);
    expect(second.headers.get("x-router-reason")).not.toBe("affinity_reuse");
    expect(second.headers.get("x-router-model")).not.toBe("glm-5.3-flash");
  });

  it("updates affinity to the served fallback route after retryable failure", async () => {
    const projectId = await seedProject(h.d1, { id: "p-aff-switch" });
    const key = await seedKey(h.d1, projectId);
    const session = "sess-aff-switch";

    const first = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "classification", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("x-router-model")).toBe("glm-5.3-flash");

    h.upstream.behavior = (call) => {
      const body = JSON.parse(call.body) as { model: string };
      if (body.model === "z-ai/glm-5.3-flash") {
        throw new UpstreamCallError("router_upstream_failure", "retry", {
          upstreamStatus: 503,
          retryable: true,
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    };

    const second = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "classification", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(second.status).toBe(200);
    expect(second.headers.get("x-router-reason")).toBe("fallback_used");
    expect(second.headers.get("x-router-model")).toBe("glm-5.3");

    h.upstream.behavior = () =>
      new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    const third = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "classification", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(third.status).toBe(200);
    expect(third.headers.get("x-router-reason")).toBe("affinity_reuse");
    expect(third.headers.get("x-router-model")).toBe("glm-5.3");
  });

  it("invalidates affinity on policy version change", async () => {
    const projectId = await seedProject(h.d1, { id: "p-aff-policy-bump" });
    const key = await seedKey(h.d1, projectId);
    const session = "sess-aff-policy";

    const first = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(first.status).toBe(200);

    const bumped = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as Record<string, unknown>;
    bumped.version = "v6";
    const validated = validatePolicyDocument(bumped);
    if (validated === null) throw new Error("custom policy failed validation");
    const hash = await policyDocHash(validated);
    h.d1.policies.set(`${projectId}:v6`, {
      id: `pol-${projectId}-v6`,
      project_id: projectId,
      version: "v6",
      status: "accepted",
      document: JSON.stringify(bumped),
      doc_hash: hash,
      created_at: 1_700_000_000_000,
      accepted_at: 1_700_000_000_200,
    });

    const second = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation", session_id: session },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(second.status).toBe(200);
    expect(second.headers.get("x-router-policy-version")).toBe("v6");
    expect(second.headers.get("x-router-reason")).not.toBe("affinity_reuse");
  });
});

describe("Stage 2: policy authority and validator escalation", () => {
  it("uses canonical D1 accepted policy over invalid KV snapshots", async () => {
    const projectId = await seedProject(h.d1, { id: "p-policy" });
    const key = await seedKey(h.d1, projectId);
    const custom = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as Record<string, unknown>;
    custom.version = "v9";
    // Degrade flash quality for general-generation so Balance picks GLM.
    (custom.quality as Record<string, Record<string, number>>)["general-generation"]["glm-5.3-flash"] = 0.2;
    const validated = validatePolicyDocument(custom);
    if (validated === null) throw new Error("custom policy failed validation");
    const hash = await policyDocHash(validated);
    h.d1.policies.set(`${projectId}:v9`, {
      id: `pol-${projectId}-v9`,
      project_id: projectId,
      version: "v9",
      status: "accepted",
      document: JSON.stringify(custom),
      doc_hash: hash,
      created_at: 1_700_000_000_000,
      accepted_at: 1_700_000_000_010,
    });
    // Poison KV with an invalid snapshot. Router must ignore it.
    await h.kv.put(
      `policy|v1|${projectId}|latest`,
      JSON.stringify({ schema: 1, policyVersion: "v9", docHash: "deadbeef", document: custom }),
    );

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-policy-version")).toBe("v9");
    expect(res.headers.get("x-router-model")).toBe("glm-5.3");
  });

  it("falls back to default policy when D1 accepted row hash is invalid", async () => {
    const projectId = await seedProject(h.d1, { id: "p-policy-bad" });
    const key = await seedKey(h.d1, projectId);
    const custom = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as Record<string, unknown>;
    custom.version = "v8";
    h.d1.policies.set(`${projectId}:v8`, {
      id: `pol-${projectId}-v8`,
      project_id: projectId,
      version: "v8",
      status: "accepted",
      document: JSON.stringify(custom),
      doc_hash: "bad-hash",
      created_at: 1_700_000_000_000,
      accepted_at: 1_700_000_000_010,
    });

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-policy-version")).toBe("v5");
  });

  it("escalates invalid structured output before commit with a strict cap", async () => {
    const projectId = await seedProject(h.d1, { id: "p-escalate" });
    const key = await seedKey(h.d1, projectId);
    let call = 0;
    h.upstream.behavior = () => {
      call += 1;
      if (call === 1) return completion("not-json");
      return completion('{"ok":true}');
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(call).toBe(2);
    expect(res.headers.get("x-router-reason")).toBe("escalated");
    expect(res.headers.get("x-router-model")).toBe("gpt-6.2-sol-ultra");
  });

  it("does not escalate structured streaming responses (must choose up front)", async () => {
    const projectId = await seedProject(h.d1, { id: "p-escalate-stream" });
    const key = await seedKey(h.d1, projectId);
    let call = 0;
    h.upstream.behavior = () => {
      call += 1;
      return new Response("data: not-json\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      stream: true,
      temperature: 0.3,
      router: { task: "general-generation" },
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(call).toBe(1);
    expect(res.headers.get("x-router-model")).toBe("gpt-6.2-sol-ultra");
  });

  it("does not replace an explicit model on structured streaming requests", async () => {
    const projectId = await seedProject(h.d1, { id: "p-explicit-structured-stream" });
    const key = await seedKey(h.d1, projectId);
    h.upstream.behavior = () =>
      new Response("data: ok\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });

    const res = await chatRequest(h.env, key, {
      model: "glm-5.3",
      stream: true,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-model")).toBe("glm-5.3");
    await res.text();
  });

  it("validates structured outputs with bounded read even when content-length is missing", async () => {
    const projectId = await seedProject(h.d1, { id: "p-escalate-no-cl" });
    const key = await seedKey(h.d1, projectId);
    let call = 0;
    h.upstream.behavior = () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            id: "cmpl-1",
            choices: [{ index: 0, message: { role: "assistant", content: "not-json" }, finish_reason: "stop" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return completion('{"ok":true}');
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(call).toBe(2);
    expect(res.headers.get("x-router-reason")).toBe("escalated");
  });

  it("fails closed and cancels a dynamically over-cap structured response despite a lying small length", async () => {
    const projectId = await seedProject(h.d1, { id: "p-structured-overcap-dynamic" });
    const key = await seedKey(h.d1, projectId);
    let cancelled = false;
    h.upstream.behavior = () => oversizedCompletionStream("1", () => {
      cancelled = true;
    });

    const res = await chatRequest(h.env, key, {
      model: "glm-5.3",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(502);
    expect(h.upstream.calls).toHaveLength(1);
    expect(cancelled).toBe(true);
    const envelope = await readJson<RouterErrorEnvelope>(res);
    expect(envelope.error.code).toBe("router_upstream_failure");
  });

  it("cancels a declared over-cap response and escalates before commit", async () => {
    const projectId = await seedProject(h.d1, { id: "p-structured-overcap-declared" });
    const key = await seedKey(h.d1, projectId);
    let cancelled = false;
    let call = 0;
    h.upstream.behavior = () => {
      call += 1;
      if (call === 1) {
        return oversizedCompletionStream(
          String(MAX_VALIDATION_BUFFER_BYTES + 1),
          () => {
            cancelled = true;
          },
        );
      }
      return completion('{"ok":true}');
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation" },
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(200);
    expect(call).toBe(2);
    expect(cancelled).toBe(true);
    expect(res.headers.get("x-router-reason")).toBe("escalated");
  });

  it("fails closed when the final structured candidate is invalid", async () => {
    const projectId = await seedProject(h.d1, { id: "p-structured-final-invalid" });
    const key = await seedKey(h.d1, projectId);
    h.upstream.behavior = () => completion("not-json");

    const res = await chatRequest(h.env, key, {
      model: "auto:intelligence",
      router: { task: "general-generation" },
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(502);
    expect(h.upstream.calls).toHaveLength(1);
    const envelope = await readJson<RouterErrorEnvelope>(res);
    expect(envelope.error.code).toBe("router_upstream_failure");
  });

  it("falls back when structured response buffering times out before commit", async () => {
    const projectId = await seedProject(h.d1, { id: "p-structured-body-timeout" });
    const key = await seedKey(h.d1, projectId);
    let call = 0;
    h.upstream.behavior = () => {
      call += 1;
      if (call === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error("router_upstream_timeout:idle"));
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return completion('{"ok":true}');
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation" },
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(200);
    expect(call).toBe(2);
    expect(res.headers.get("x-router-reason")).toBe("fallback_used");
    expect(res.headers.get("x-router-fallback-count")).toBe("1");
  });

  it("forwards strict json_schema shape and require_parameters for structured requests", async () => {
    const projectId = await seedProject(h.d1, { id: "p-structured-forward" });
    const key = await seedKey(h.d1, projectId);
    h.upstream.behavior = () => completion('{"answer":"ok"}');
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "structured-extraction" },
      response_format: {
        type: "json_schema",
        json_schema: {
          schema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
          },
        },
      },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(h.upstream.calls[0].body) as Record<string, unknown>;
    expect(body.provider).toEqual({
      allow_fallbacks: true,
      data_collection: "allow",
      preferred_max_latency: { p90: 3 },
      require_parameters: true,
    });
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "router_schema",
        strict: true,
        schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
        },
      },
    });
  });

  it("forwards tool subset and require_parameters for tool requests", async () => {
    const projectId = await seedProject(h.d1, { id: "p-tools-forward" });
    const key = await seedKey(h.d1, projectId);
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "tool-agent" },
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            parameters: {
              type: "object",
              properties: { q: { type: "string" } },
              required: ["q"],
            },
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "lookup" } },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(h.upstream.calls[0].body) as Record<string, unknown>;
    expect(body.provider).toEqual({
      allow_fallbacks: true,
      data_collection: "allow",
      preferred_max_latency: { p90: 3 },
      require_parameters: true,
    });
    expect((body.tools as unknown[]).length).toBe(1);
    expect(body.tool_choice).toEqual({ type: "function", function: { name: "lookup" } });
  });

  it("caller metadata cannot relax high-risk unknown-task defaults", async () => {
    const projectId = await seedProject(h.d1, { id: "p-risk" });
    const key = await seedKey(h.d1, projectId);
    const res = await chatRequest(h.env, key, {
      model: "auto:cost",
      temperature: 0.3,
      router: { task: "totally-unknown-task", risk: "low" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-model")).not.toBe("glm-5.3-flash");
  });

  it("preserves OpenAI-compatible router envelopes on policy/upstream errors", async () => {
    const projectId = await seedProject(h.d1, { id: "p-errors" });
    const key = await seedKey(h.d1, projectId);
    h.upstream.behavior = () => {
      throw new UpstreamCallError("router_upstream_failure", "x", {
        upstreamStatus: 401,
        retryable: false,
      });
    };
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      temperature: 0.3,
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(502);
    const envelope = await readJson<RouterErrorEnvelope>(res);
    expect(envelope.error.type).toBe("router_error");
    expect(envelope.error.code).toBe("router_upstream_failure");
    expect(envelope.error.request_id).toMatch(/.+/);
  });

  it("enforces hard filters on explicit/static routes (policy exclusions apply)", async () => {
    const projectId = await seedProject(h.d1, { id: "p-static-filters" });
    const key = await seedKey(h.d1, projectId);
    const custom = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as Record<string, unknown>;
    custom.version = "v11";
    custom.excludedAliases = ["glm-5.3"];
    const validated = validatePolicyDocument(custom);
    if (validated === null) throw new Error("custom policy failed validation");
    const hash = await policyDocHash(validated);
    h.d1.policies.set(`${projectId}:v11`, {
      id: `pol-${projectId}-v11`,
      project_id: projectId,
      version: "v11",
      status: "accepted",
      document: JSON.stringify(custom),
      doc_hash: hash,
      created_at: 1_700_000_000_000,
      accepted_at: 1_700_000_000_050,
    });

    const res = await chatRequest(h.env, key, {
      model: "static:baseline",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(403);
    const envelope = await readJson<RouterErrorEnvelope>(res);
    expect(envelope.error.code).toBe("router_policy_denied");
  });

  it("uses one cumulative deadline budget across fallback attempts", async () => {
    const projectId = await seedProject(h.d1, { id: "p-deadline-budget" });
    const key = await seedKey(h.d1, projectId);
    let call = 0;
    h.upstream.behavior = async () => {
      call += 1;
      if (call === 1) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        throw new UpstreamCallError("router_upstream_failure", "retry", {
          upstreamStatus: 503,
          retryable: true,
        });
      }
      throw new UpstreamCallError("router_upstream_failure", "stop", {
        upstreamStatus: 401,
        retryable: false,
      });
    };

    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(502);
    expect(h.upstream.calls.length).toBe(2);
    const first = h.upstream.calls[0].opts.totalTimeoutMs;
    const second = h.upstream.calls[1].opts.totalTimeoutMs;
    expect(second).toBeLessThan(first);
  });

  it("includes pre-upstream policy work in the request-wide deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    try {
      const projectId = await seedProject(h.d1, { id: "p-deadline-prework" });
      const key = await seedKey(h.d1, projectId);
      const hash = await policyDocHash(DEFAULT_POLICY);
      h.d1.policies.set(`${projectId}:v3`, {
        id: `pol-${projectId}-v3`,
        project_id: projectId,
        version: "v5",
        status: "accepted",
        document: JSON.stringify(DEFAULT_POLICY),
        doc_hash: hash,
        created_at: 1_700_000_000_000,
        accepted_at: 1_700_000_000_001,
      });
      const originalGet = h.kv.get.bind(h.kv);
      vi.spyOn(h.kv, "get").mockImplementation(async (keyName) => {
        if (keyName.startsWith("policy|")) vi.setSystemTime(1_002_500);
        return originalGet(keyName);
      });

      const pending = chatRequest(h.env, key, {
        model: "auto:balance",
        messages: [{ role: "user", content: "hi" }],
      });
      await vi.runAllTimersAsync();
      const res = await pending;

      expect(res.status).toBe(504);
      expect(h.upstream.calls).toHaveLength(0);
      const envelope = await readJson<RouterErrorEnvelope>(res);
      expect(envelope.error.code).toBe("router_upstream_timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});

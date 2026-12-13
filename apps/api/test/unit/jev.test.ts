import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatCompletionRequestSchema } from "@ai-smart-router/shared";
import { applyJevEvidence, evaluateJev, needsJevEvidence, parseJevEvidence } from "../../src/routing/jev";
import { extractFeatures } from "../../src/routing/features";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { makeEnv } from "../helpers";

const output = (score = 1.8, confidence = 0.95) => ({
  answers: { complexity: { type: "score", score, confidence } },
  usage: { input_tokens: 100, output_tokens: 20 },
});
function setup() {
  const run = vi.fn<(model: string, input: Record<string, unknown>, options: AiOptions) => Promise<unknown>>()
    .mockResolvedValue(output());
  const { env } = makeEnv({ AI: { run }, ROUTER_JEV_MODE: "escalate", ROUTER_JEV_PROJECTS: "demo" });
  const request = ChatCompletionRequestSchema.parse({
    model: "auto:balance", messages: [{ role: "user", content: "hello" }],
  });
  const features = extractFeatures({ request, policy: DEFAULT_POLICY, routerTotalTimeoutMs: 10_000 });
  return { run, input: { env, projectId: "demo", request, features, automatic: true,
    killSwitch: false, privacyRestricted: false, remainingMs: 10_000 } };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("Jev complexity evaluator", () => {
  it("uses the named authenticated binding with caching/logging disabled and no retry", async () => {
    const { input, run } = setup();
    input.request.messages.unshift({ role: "system", content: "private instructions" });
    const result = await evaluateJev(input);
    expect(result).toMatchObject({ status: "accepted", score: 0.9, confidence: 0.95, inputTokens: 100 });
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0]).toBe("typesafe/jev");
    expect(run.mock.calls[0][1].state).toEqual({ user_request: "hello" });
    expect(run.mock.calls[0][2].gateway).toEqual({
      id: "test-gateway", collectLog: false, skipCache: true, requestTimeoutMs: 800, retries: { maxAttempts: 1 },
    });
    expect(JSON.stringify(result)).not.toContain("hello");
  });

  it.each([
    { automatic: false }, { killSwitch: true }, { privacyRestricted: true },
    { remainingMs: 999 }, { projectId: "other" },
  ])("skips before network for %j", async (change) => {
    const { input, run } = setup();
    expect((await evaluateJev({ ...input, ...change })).status).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["off", undefined, "typo"])("requires explicit enabled mode (%s)", async (mode) => {
    const { input, run } = setup();
    expect((await evaluateJev({ ...input, env: { ...input.env, ROUTER_JEV_MODE: mode } })).status).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { task: "general-generation" }, { complexity: "simple" }, { max_cost_microusd: 1 },
  ])("respects explicit router intent %j", async (router) => {
    const { input, run } = setup();
    input.request = ChatCompletionRequestSchema.parse({ ...input.request, router });
    expect((await evaluateJev(input)).status).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  });

  it("skips oversized UTF-8 text and consequential work", async () => {
    const { input, run } = setup();
    input.request.messages = [{ role: "user", content: "界".repeat(3_000) }];
    expect((await evaluateJev(input)).status).toBe("skipped");
    input.request.messages = [{ role: "user", content: "hello" }];
    for (const change of [{ tools: true }, { riskClass: "high" as const }, { complexityScore: 0.85 }]) {
      expect((await evaluateJev({ ...input, features: { ...input.features, ...change } })).status).toBe("skipped");
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("evaluates uncertainty or a tier boundary and skips clear local decisions", async () => {
    const { input, run } = setup();
    expect(needsJevEvidence({ ...input.features, classifierConfidence: 0.95, complexityScore: 0.2 })).toBe(false);
    expect(needsJevEvidence({ ...input.features, classifierConfidence: 0.95, complexityScore: 0.46 })).toBe(true);
    expect((await evaluateJev({ ...input, features: {
      ...input.features, classifierConfidence: 0.95, complexityScore: 0.2,
    } })).status).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  });

  it("returns on deadline even if the provider ignores abort", async () => {
    vi.useFakeTimers();
    const { input, run } = setup();
    run.mockImplementation(() => new Promise(() => {}));
    const pending = evaluateJev(input);
    await vi.advanceTimersByTimeAsync(800);
    expect(await pending).toEqual({ status: "timeout", durationMs: 800 });
    expect(run.mock.calls[0][2].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("contains provider errors without exposing their content", async () => {
    const { input, run } = setup();
    run.mockRejectedValue(new Error("private provider body"));
    expect(await evaluateJev(input)).toMatchObject({ status: "unavailable" });
  });

  it("accepts the live Cloudflare completed-job envelope", () => {
    expect(parseJevEvidence({ state: "Completed", result: output() }, 10))
      .toMatchObject({ status: "accepted", score: 0.9 });
    expect(parseJevEvidence({ state: "Failed", result: output() }, 10).status).toBe("invalid");
  });

  it.each([null, {}, output(NaN), output(-1), output(3), output(1, Infinity), output(1, -1)])(
    "rejects malformed provider output", (raw) => expect(parseJevEvidence(raw, 5).status).toBe("invalid"),
  );

  it("escalates only with sufficient confidence and never downgrades or mutates local features", () => {
    const { input } = setup();
    const original = { ...input.features };
    expect(applyJevEvidence(input.features, parseJevEvidence(output(2), 5)).complexityScore).toBe(1);
    expect(applyJevEvidence(input.features, parseJevEvidence(output(2, 0.84), 5))).toEqual(original);
    expect(applyJevEvidence(input.features, parseJevEvidence(output(0), 5))).toEqual(original);
    expect(input.features).toEqual(original);
  });
});

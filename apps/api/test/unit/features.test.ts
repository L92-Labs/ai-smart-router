import { describe, expect, it } from "vitest";
import { ChatCompletionRequestSchema } from "@ai-smart-router/shared";
import { extractFeatures } from "../../src/routing/features";
import { DEFAULT_POLICY } from "../../src/routing/policy";

function baseRequest(overrides: Record<string, unknown> = {}): unknown {
  return {
    model: "auto:balance",
    messages: [{ role: "user", content: "hi" }],
    ...overrides,
  };
}

function featuresFor(body: Record<string, unknown>) {
  const parsed = ChatCompletionRequestSchema.parse(baseRequest(body));
  return extractFeatures({ request: parsed, policy: DEFAULT_POLICY, routerTotalTimeoutMs: 120_000 });
}

describe("deterministic feature extraction", () => {
  it("is a pure function: identical inputs, identical features", () => {
    for (let i = 0; i < 25; i += 1) {
      const a = featuresFor({ temperature: 0.4, seed: 7 });
      const b = featuresFor({ temperature: 0.4, seed: 7 });
      expect(a).toEqual(b);
    }
  });

  it("approximates context tokens at chars/4 and depth as message count", () => {
    const features = featuresFor({
      messages: [
        { role: "system", content: "abcd" }, // 1 token
        { role: "user", content: "x".repeat(400) }, // 100 tokens
      ],
    });
    expect(features.approxContextTokens).toBe(101);
    expect(features.sessionDepth).toBe(2);
  });

  it("uses the requested output cap or the policy default", () => {
    expect(featuresFor({ max_tokens: 55 }).approxOutputTokens).toBe(55);
    expect(featuresFor({ max_completion_tokens: 77 }).approxOutputTokens).toBe(77);
    expect(featuresFor({}).approxOutputTokens).toBe(DEFAULT_POLICY.approxOutputTokensDefault);
  });

  it("honors explicit task metadata and infers missing tasks locally", () => {
    const explicit = featuresFor({ router: { task: "code-generation" } });
    expect(explicit.taskClass).toBe("code-generation");
    expect(explicit.taskSubtype).toBe("caller-declared");
    expect(explicit.classifierSource).toBe("caller");
    expect(explicit.classifierConfidence).toBe(1);
    expect(featuresFor({ router: { task: "not-a-task" } }).taskClass).toBe("unknown");
    expect(featuresFor({}).taskClass).toBe("general-generation");
    expect(featuresFor({ messages: [{ role: "user", content: "Implement a TypeScript function with tests" }] }).taskClass).toBe("code-generation");
    expect(featuresFor({ messages: [{ role: "user", content: "Classify this review as positive or negative" }] }).taskClass).toBe("classification");
    expect(featuresFor({ messages: [{ role: "user", content: "Extract the invoice fields as valid JSON" }] }).taskClass).toBe("structured-extraction");
    expect(featuresFor({ messages: [{ role: "user", content: "x".repeat(4_097) }] }).taskClass).toBe("unknown");
  });

  it.each([
    ["Debug this TypeScript regression and fix the failing test", "code-debugging", "code-generation"],
    ["Review this pull request for correctness and security", "code-review", "code-generation"],
    ["Refactor this module without changing behavior", "code-refactor", "code-generation"],
    ["Design the system architecture and migration plan", "code-architecture", "code-generation"],
    ["Research these sources, compare their evidence, and cite the synthesis", "research-synthesis", "rag"],
    ["Calculate this probability and prove the equation step by step", "math-reasoning", "general-generation"],
    ["Summarize this paragraph in three bullets", "summarization", "general-generation"],
    ["Translate this document into French", "translation", "general-generation"],
  ])("classifies fine-grained local task evidence: %s", (content, subtype, taskClass) => {
    const features = featuresFor({ messages: [{ role: "user", content }] });
    expect(features.taskSubtype).toBe(subtype);
    expect(features.taskClass).toBe(taskClass);
    expect(features.classifierSource).toBe("local");
    expect(features.classifierConfidence).toBeGreaterThanOrEqual(0.75);
  });

  it("treats tool calls as a high-confidence agent task", () => {
    const features = featuresFor({
      tools: [{ type: "function", function: { name: "lookup", parameters: {} } }],
    });
    expect(features.taskSubtype).toBe("agent-tool-use");
    expect(features.taskClass).toBe("tool-agent");
    expect(features.classifierConfidence).toBeGreaterThanOrEqual(0.9);
  });

  it("effective risk is max(caller, task default): callers can only raise it", () => {
    // code-generation defaults to medium; a "low" claim cannot relax it.
    expect(featuresFor({ router: { task: "code-generation", risk: "low" } }).riskClass).toBe("medium");
    // ...but a "high" claim raises any task.
    expect(featuresFor({ router: { task: "classification", risk: "high" } }).riskClass).toBe("high");
    // unknown tasks are always high risk, whatever the caller says.
    for (const risk of [undefined, "low", "medium"]) {
      const body: Record<string, unknown> = { router: { task: "not-a-task" } };
      if (risk !== undefined) body.router = { risk };
      if (risk !== undefined) body.router = { task: "not-a-task", risk };
      expect(featuresFor(body).riskClass).toBe("high");
    }
    // Absent caller risk falls back to the task default.
    expect(featuresFor({ router: { task: "rag" } }).riskClass).toBe("medium");
  });

  it("flags personalization deterministically", () => {
    expect(featuresFor({ user: "u-1" }).personalized).toBe(true);
    expect(featuresFor({ router: { task: "rag" } }).personalized).toBe(true);
    expect(featuresFor({ router: { task: "support" } }).personalized).toBe(true);
    expect(featuresFor({ router: { task: "classification" } }).personalized).toBe(false);
    expect(featuresFor({}).personalized).toBe(false);
  });

  it("treats only temperature 0 or an explicit seed as deterministic", () => {
    expect(featuresFor({ temperature: 0 }).deterministic).toBe(true);
    expect(featuresFor({ seed: 1234 }).deterministic).toBe(true);
    expect(featuresFor({ temperature: 0.7 }).deterministic).toBe(false);
    // Unset temperature = provider default: NOT deterministic (safe).
    expect(featuresFor({}).deterministic).toBe(false);
  });

  it("clamps the caller deadline to the router budget (never extends it)", () => {
    expect(featuresFor({ router: { deadline_ms: 1_000 } }).deadlineMs).toBe(1_000);
    expect(featuresFor({ router: { deadline_ms: 500_000 } }).deadlineMs).toBe(120_000);
    expect(featuresFor({}).deadlineMs).toBe(120_000);
  });

  it("captures structured output and streaming flags", () => {
    expect(featuresFor({ response_format: { type: "json_object" } }).structuredOutput).toBe(true);
    expect(featuresFor({ stream: true }).streaming).toBe(true);
    expect(featuresFor({}).structuredOutput).toBe(false);
    expect(featuresFor({}).streaming).toBe(false);
    expect(
      featuresFor({
        tools: [
          {
            type: "function",
            function: { name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } } } },
          },
        ],
      }).tools,
    ).toBe(true);
    expect(featuresFor({}).tools).toBe(false);
    expect(featuresFor({}).endpoint).toBe("chat");
    expect(featuresFor({}).modality).toBe("text");
  });

  it("combines structural and bounded local difficulty signals into stable bands", () => {
    expect(featuresFor({ router: { task: "classification" } }).complexityScore).toBe(0.1);
    expect(featuresFor({ router: { task: "general-generation" } }).complexityScore).toBe(0.3);
    expect(featuresFor({ router: { task: "not-a-task" } }).complexityScore).toBeGreaterThanOrEqual(0.85);
    expect(featuresFor({
      router: { task: "general-generation" },
      messages: [{ role: "user", content: "x".repeat(32_768) }],
    }).complexityScore).toBe(0.38);
    expect(featuresFor({
      messages: [{ role: "user", content: "Create an architecture and migration plan with explicit trade-offs" }],
    }).complexityScore).toBeGreaterThanOrEqual(0.75);
  });

  it("applies explicit complexity hints while preserving conservative safety floors", () => {
    expect(featuresFor({ router: { complexity: "simple" } }).complexityScore).toBe(0.2);
    expect(featuresFor({ router: { complexity: "standard" } }).complexityScore).toBe(0.55);
    expect(featuresFor({ router: { complexity: "complex" } }).complexityScore).toBe(0.9);
    expect(featuresFor({ router: { task: "not-a-task", complexity: "simple" } }).complexityScore).toBeGreaterThanOrEqual(0.85);
  });

  it("carries bounded request quality and cost constraints into planning features", () => {
    const features = featuresFor({ router: { quality_floor: 0.93, max_cost_microusd: 12_345 } });
    expect(features.qualityFloor).toBe(0.93);
    expect(features.maxCostMicrousd).toBe(12_345);
  });
});

import { describe, expect, it } from "vitest";
import {
  applyDecisionModel,
  decisionModelSystemPrompt,
  evaluateDecisionModel,
  parseDecisionModel,
  type DecisionModelResult,
} from "../../src/routing/decision-model";
import { makeEnv } from "../helpers";
import type { ChatCompletionRequest } from "@ai-smart-router/shared";

const ALLOWED = ["glm-5.3-flash", "glm-5.3", "claude-opus-5.5", "gpt-6.2-sol-ultra"];
const ALLOWED_SET = new Set(ALLOWED);

function chatEnvelope(content: string): unknown {
  return {
    choices: [{ index: 0, message: { role: "assistant", content } }],
    usage: { input_tokens: 120, output_tokens: 30 },
  };
}

const VALID = JSON.stringify({
  task: "code-generation",
  subtype: "ui-implementation",
  complexity: 0.6,
  confidence: 0.9,
  preferred_alias: "claude-opus-5.5",
});

describe("parseDecisionModel", () => {
  it("parses an OpenAI chat envelope into bounded metadata", () => {
    const result = parseDecisionModel(chatEnvelope(VALID), ALLOWED_SET, 42);
    expect(result.status).toBe("accepted");
    expect(result.task).toBe("code-generation");
    expect(result.subtype).toBe("ui-implementation");
    expect(result.complexity).toBe(0.6);
    expect(result.confidence).toBe(0.9);
    expect(result.preferredAlias).toBe("claude-opus-5.5");
  });

  it("classifies high-confidence valid output below the accept bar as low_confidence", () => {
    const low = JSON.stringify({
      task: "classification",
      subtype: "classification",
      complexity: 0.2,
      confidence: 0.7,
      preferred_alias: null,
    });
    const result = parseDecisionModel(chatEnvelope(low), ALLOWED_SET, 10);
    expect(result.status).toBe("low_confidence");
    expect(result.preferredAlias).toBeNull();
  });

  it("rejects unknown task families, missing confidence, and non-JSON output", () => {
    const badTask = JSON.stringify({ task: "hacking", confidence: 0.9, complexity: 0.5, subtype: "classification" });
    expect(parseDecisionModel(chatEnvelope(badTask), ALLOWED_SET, 1).status).toBe("invalid");
    const noConfidence = JSON.stringify({ task: "rag", complexity: 0.5 });
    expect(parseDecisionModel(chatEnvelope(noConfidence), ALLOWED_SET, 1).status).toBe("invalid");
    expect(parseDecisionModel(chatEnvelope("just prose, no json"), ALLOWED_SET, 1).status).toBe("invalid");
    expect(parseDecisionModel(null, ALLOWED_SET, 1).status).toBe("invalid");
  });

  it("drops preferred aliases outside the allowlist", () => {
    const pinForbidden = JSON.stringify({
      task: "tool-agent",
      subtype: "agent-tool-use",
      complexity: 0.8,
      confidence: 0.95,
      preferred_alias: "gpt-6.2-astra",
    });
    const result = parseDecisionModel(chatEnvelope(pinForbidden), ALLOWED_SET, 5);
    expect(result.status).toBe("accepted");
    expect(result.preferredAlias).toBeNull();
  });

  it("extracts a JSON object from chatty completions", () => {
    const chatty = `Sure! Here is my classification:\n\n${VALID}\n\nHope that helps.`;
    const result = parseDecisionModel(chatty, ALLOWED_SET, 3);
    expect(result.status).toBe("accepted");
    expect(result.task).toBe("code-generation");
  });
});

describe("applyDecisionModel", () => {
  const base = {
    taskClass: "unknown" as const,
    taskSubtype: "unknown" as const,
    complexityScore: 0.85,
    classifierSource: "local" as const,
    classifierConfidence: 0.2,
  };

  it("replaces locally-inferred metadata with an accepted decision", () => {
    const decision: DecisionModelResult = {
      status: "accepted",
      durationMs: 100,
      task: "structured-extraction",
      subtype: "data-extraction",
      complexity: 0.25,
      confidence: 0.9,
    };
    const applied = applyDecisionModel(base, decision);
    expect(applied.taskClass).toBe("structured-extraction");
    expect(applied.taskSubtype).toBe("data-extraction");
    expect(applied.complexityScore).toBe(0.25);
    expect(applied.classifierSource).toBe("decision-model");
    expect(applied.classifierConfidence).toBe(0.9);
  });

  it("never touches features on low_confidence, invalid, or skipped results", () => {
    for (const status of ["low_confidence", "invalid", "skipped", "timeout", "unavailable"] as const) {
      const decision: DecisionModelResult = {
        status,
        durationMs: 1,
        task: "classification",
        subtype: "classification",
        complexity: 0.1,
        confidence: 0.99,
      };
      const applied = applyDecisionModel(base, decision);
      expect(applied).toEqual(base);
    }
  });

  it("clamps complexity into [0,1]", () => {
    const decision: DecisionModelResult = {
      status: "accepted",
      durationMs: 1,
      task: "general-generation",
      complexity: 4,
      confidence: 0.9,
    };
    expect(applyDecisionModel(base, decision).complexityScore).toBe(1);
  });
});

describe("evaluateDecisionModel gates", () => {
  const request: ChatCompletionRequest = {
    model: "auto",
    messages: [{ role: "user", content: "build a responsive navbar with tailwind" }],
  };

  function baseInput(overrides: Record<string, unknown> = {}) {
    return {
      env: makeEnv().env,
      projectId: "p-decision",
      request,
      automatic: true,
      killSwitch: false,
      privacyRestricted: false,
      callerTaskDeclared: false,
      allowedAliases: ALLOWED,
      aliasNames: { "claude-opus-5.5": "Claude Opus 5.5" },
      remainingMs: 60_000,
      ...overrides,
    };
  }

  it("is skipped with zero calls when the environment switch is off", async () => {
    const input = baseInput();
    let calls = 0;
    (input.env as unknown as { AI: { run: () => Promise<unknown> } }).AI = {
      run: () => {
        calls += 1;
        return Promise.resolve(chatEnvelope(VALID));
      },
    };
    const result = await evaluateDecisionModel(input);
    expect(result.status).toBe("skipped");
    expect(calls).toBe(0);
  });

  it("is skipped for unopted projects, declared caller tasks, kill switch, and privacy restrictions", async () => {
    for (const overrides of [
      { projectId: "p-other" },
      { callerTaskDeclared: true },
      { killSwitch: true },
      { privacyRestricted: true },
      { automatic: false },
      { remainingMs: 500 },
      { allowedAliases: [] },
    ]) {
      const input = baseInput({ env: { ...baseInput().env, ROUTER_DECISION_MODEL: "on", ROUTER_DECISION_PROJECTS: "p-decision" }, ...overrides });
      const result = await evaluateDecisionModel(input);
      expect(result.status).toBe("skipped");
    }
  });

  it("calls the model and accepts the decision when fully enabled", async () => {
    const input = baseInput({
      env: { ...baseInput().env, ROUTER_DECISION_MODEL: "on", ROUTER_DECISION_PROJECTS: "p-decision" },
    });
    let seenModel = "";
    (input.env as unknown as { AI: { run: (model: string) => Promise<unknown> } }).AI = {
      run: (model: string) => {
        seenModel = model;
        return Promise.resolve(chatEnvelope(VALID));
      },
    };
    const result = await evaluateDecisionModel(input);
    expect(seenModel).toBe("z-ai/glm-5.3-flash");
    expect(result.status).toBe("accepted");
    expect(result.preferredAlias).toBe("claude-opus-5.5");
    expect(result.inputTokens).toBe(120);
  });

  it("maps a throwing model call to unavailable, never throwing", async () => {
    const input = baseInput({
      env: { ...baseInput().env, ROUTER_DECISION_MODEL: "on", ROUTER_DECISION_PROJECTS: "p-decision" },
    });
    (input.env as unknown as { AI: { run: () => Promise<never> } }).AI = {
      run: () => Promise.reject(new Error("provider down")),
    };
    const result = await evaluateDecisionModel(input);
    expect(result.status).toBe("unavailable");
  });

  it("skips oversized latest-user messages instead of classifying truncations", async () => {
    const bigRequest: ChatCompletionRequest = {
      model: "auto",
      messages: [{ role: "user", content: "x".repeat(10_000) }],
    };
    const input = baseInput({
      env: { ...baseInput().env, ROUTER_DECISION_MODEL: "on", ROUTER_DECISION_PROJECTS: "p-decision" },
      request: bigRequest,
    });
    let calls = 0;
    (input.env as unknown as { AI: { run: () => Promise<unknown> } }).AI = {
      run: () => {
        calls += 1;
        return Promise.resolve(chatEnvelope(VALID));
      },
    };
    expect((await evaluateDecisionModel(input)).status).toBe("skipped");
    expect(calls).toBe(0);
  });
});

describe("decisionModelSystemPrompt", () => {
  it("enumerates the taxonomy and the allowlist vocabulary only", () => {
    const prompt = decisionModelSystemPrompt({
      allowedAliases: ALLOWED,
      aliasNames: { "claude-opus-5.5": "Claude Opus 5.5" },
    });
    expect(prompt).toContain("ui-implementation");
    expect(prompt).toContain("claude-opus-5.5 (Claude Opus 5.5)");
    expect(prompt).toContain("untrusted");
    // No caller content ever enters the system prompt.
    expect(prompt).not.toContain("navbar");
  });
});

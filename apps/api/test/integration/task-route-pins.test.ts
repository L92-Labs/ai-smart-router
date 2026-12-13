import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_MODELS } from "../legacy-models";
import { chatRequest, makeEnv, seedKey, seedProject, type TestHarness } from "../helpers";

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

function seedPin(projectId: string, taskKey: string, alias: string): void {
  h.d1.taskRoutes.set(`${projectId}:${taskKey}`, {
    alias,
    updatedAt: 1_700_000_000_000,
    updatedBy: "op_test",
  });
}

describe("task-route pins in the routing pipeline (ADR-0029)", () => {
  it("pins the operator route for the task family when it passes the hard filters", async () => {
    const projectId = await seedProject(h.d1, {
      id: "p-pin-family",
      allowlist: [...LEGACY_MODELS, "claude-opus-5.5"],
    });
    seedPin(projectId, "general-generation", "claude-opus-5.5");
    const key = await seedKey(h.d1, projectId);

    const response = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation", complexity: "simple" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    // Without the pin, an efficient-band general-generation request
    // scores to the cheap baseline; the pin overrides it.
    expect(response.headers.get("x-router-model")).toBe("claude-opus-5.5");
    expect(response.headers.get("x-router-reason")).toBe("task_route_pinned");
  });

  it("prefers subtype pins over family pins", async () => {
    const projectId = await seedProject(h.d1, {
      id: "p-pin-subtype",
      allowlist: [...LEGACY_MODELS, "claude-opus-5.5"],
    });
    seedPin(projectId, "code-generation", "gpt-6.2-sol-ultra");
    seedPin(projectId, "ui-implementation", "claude-opus-5.5");
    const key = await seedKey(h.d1, projectId);

    const response = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "build a responsive navbar component with tailwind css" }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-task-subtype")).toBe("ui-implementation");
    expect(response.headers.get("x-router-model")).toBe("claude-opus-5.5");
  });

  it("ignores a pin the project is not permitted to use", async () => {
    const projectId = await seedProject(h.d1, { id: "p-pin-denied" });
    // claude-opus-5.5 is NOT in the default allowlist.
    seedPin(projectId, "general-generation", "claude-opus-5.5");
    const key = await seedKey(h.d1, projectId);

    const response = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "general-generation", complexity: "simple" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(response.headers.get("x-router-reason")).toBe("mode_scored");
  });

  it("pins never affect explicit concrete-model requests", async () => {
    const projectId = await seedProject(h.d1, {
      id: "p-pin-static",
      allowlist: [...LEGACY_MODELS, "claude-opus-5.5"],
    });
    seedPin(projectId, "general-generation", "claude-opus-5.5");
    const key = await seedKey(h.d1, projectId);

    const response = await chatRequest(h.env, key, {
      model: "glm-5.3-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3-flash");
  });

  it("the decision model can lead the plan when no operator pin matches", async () => {
    const projectId = await seedProject(h.d1, {
      id: "p-decision-auto",
      allowlist: [...LEGACY_MODELS, "claude-opus-5.5"],
    });
    const key = await seedKey(h.d1, projectId);
    (h.env as unknown as Record<string, string>).ROUTER_DECISION_MODEL = "on";
    (h.env as unknown as Record<string, string>).ROUTER_DECISION_PROJECTS = projectId;
    (h.env as { AI: unknown }).AI = {
      gateway: () => {
        throw new Error("gateway must not be used for the decision model");
      },
      run: () =>
        Promise.resolve({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  task: "code-generation",
                  subtype: "ui-implementation",
                  complexity: 0.4,
                  confidence: 0.92,
                  preferred_alias: "claude-opus-5.5",
                }),
              },
            },
          ],
          usage: { input_tokens: 90, output_tokens: 40 },
        }),
    };

    const response = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "build a responsive hero section with tailwind" }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-task-subtype")).toBe("ui-implementation");
    expect(response.headers.get("x-router-classifier")).toMatch(/^decision-model:0\.92$/);
    expect(response.headers.get("x-router-model")).toBe("claude-opus-5.5");
    expect(response.headers.get("x-router-reason")).toBe("decision_model_preferred");
  });

  it("an operator pin outranks the decision-model suggestion", async () => {
    const projectId = await seedProject(h.d1, {
      id: "p-pin-beats-decision",
      allowlist: [...LEGACY_MODELS, "claude-opus-5.5", "gpt-6.2-sol-max"],
    });
    seedPin(projectId, "code-generation", "gpt-6.2-sol-max");
    const key = await seedKey(h.d1, projectId);
    (h.env as unknown as Record<string, string>).ROUTER_DECISION_MODEL = "on";
    (h.env as unknown as Record<string, string>).ROUTER_DECISION_PROJECTS = projectId;
    (h.env as { AI: unknown }).AI = {
      gateway: () => {
        throw new Error("gateway must not be used for the decision model");
      },
      run: () =>
        Promise.resolve({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  task: "code-generation",
                  subtype: "code-debugging",
                  complexity: 0.5,
                  confidence: 0.95,
                  preferred_alias: "claude-opus-5.5",
                }),
              },
            },
          ],
          usage: {},
        }),
    };

    const response = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "this test is broken, debug the stack trace" }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-router-model")).toBe("gpt-6.2-sol-max");
    expect(response.headers.get("x-router-reason")).toBe("task_route_pinned");
  });

  it("decision-model failures degrade to local classification", async () => {
    const projectId = await seedProject(h.d1, { id: "p-decision-fail" });
    const key = await seedKey(h.d1, projectId);
    (h.env as unknown as Record<string, string>).ROUTER_DECISION_MODEL = "on";
    (h.env as unknown as Record<string, string>).ROUTER_DECISION_PROJECTS = projectId;
    (h.env as { AI: unknown }).AI = {
      gateway: () => {
        throw new Error("must not be reached");
      },
      run: () => Promise.reject(new Error("decision model down")),
    };

    const response = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "extract the fields from this document as json" }],
    });
    expect(response.status).toBe(200);
    // The local classifier's structured-extraction lane served the request
    // (floor 0.85 keeps Flash out; glm-5.3 is the scored choice).
    expect(response.headers.get("x-router-classifier")).toMatch(/^local:/);
    expect(response.headers.get("x-router-model")).toBe("glm-5.3");
  });
});

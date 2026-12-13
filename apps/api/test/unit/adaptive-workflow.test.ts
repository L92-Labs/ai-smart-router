import { describe, expect, it } from "vitest";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { AdaptivePolicyWorkflow, type AdaptiveRunParams } from "../../src/adaptive/workflow";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import {
  makeEnv,
  seedAdaptiveConfig,
  seedPolicyDocument,
  seedProject,
  seedPromotion,
} from "../helpers";

describe("AdaptivePolicyWorkflow orchestration", () => {
  it("marks a claimed run failed when a durable phase exhausts retries", async () => {
    const h = makeEnv();
    const projectId = await seedProject(h.d1, { id: "p-workflow-failure" });
    await seedPolicyDocument(h.d1, projectId, { document: DEFAULT_POLICY });
    seedAdaptiveConfig(h.d1, projectId, { enabled: true });
    seedPromotion(h.d1, projectId, "glm-5.3-flash");

    const runId = "arun-workflow-failure";
    const workflow = new AdaptivePolicyWorkflow({} as ExecutionContext, h.env);
    const visited: string[] = [];
    const step = {
      do: async <T>(name: string, _config: unknown, callback: () => Promise<T>): Promise<T> => {
        visited.push(name);
        if (name === "load-evidence") throw new Error("simulated exhausted retries");
        return callback();
      },
    } as WorkflowStep;
    const event = {
      payload: { projectId, runId, source: "admin" },
    } as WorkflowEvent<AdaptiveRunParams>;

    await expect(workflow.run(event, step)).rejects.toThrow("adaptive workflow step failed");
    expect(visited).toEqual(["snapshot-and-claim", "load-evidence", "mark-failed"]);
    expect(h.d1.adaptiveRuns.get(runId)).toMatchObject({
      state: "failed",
      failure_code: "workflow_step_failed",
    });
  });
});

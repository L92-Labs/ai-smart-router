import { afterEach, expect, it, vi } from "vitest";
import { chatRequest, makeEnv, seedKey, seedProject } from "../helpers";

afterEach(() => vi.restoreAllMocks());

it("uses Jev evidence in real auto routing while preserving task provenance and content privacy", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const run = vi.fn().mockResolvedValue({
    answers: { complexity: { type: "score", score: 2, confidence: 0.99 } },
    usage: { input_tokens: 12, output_tokens: 4 },
  });
  const h = makeEnv({ AI: { run }, ROUTER_JEV_MODE: "escalate", ROUTER_JEV_PROJECTS: "demo" });
  const projectId = await seedProject(h.d1, { id: "demo" });
  const key = await seedKey(h.d1, projectId);
  const response = await chatRequest(h.env, key, {
    model: "auto:balance", messages: [{ role: "user", content: "private-input-marker" }],
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-router-jev")).toBe("accepted");
  expect(response.headers.get("x-router-complexity")).toBe("1.00");
  expect(response.headers.get("x-router-model")).not.toBe("glm-5.3-flash");
  expect(run).toHaveBeenCalledOnce();
  expect(JSON.stringify(log.mock.calls)).not.toContain("private-input-marker");
  const event = log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .find((item) => item.message === "router_jev_evaluation");
  expect(event).toMatchObject({ costMicrousd: null, status: "accepted", inputTokens: 12 });
});

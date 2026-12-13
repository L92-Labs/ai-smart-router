import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatRequest, makeEnv, seedKey, seedProject, type TestHarness } from "../helpers";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => vi.restoreAllMocks());

async function shadowKey(id: string): Promise<string> {
  const projectId = await seedProject(h.d1, {
    id,
    shadow: {
      enabled: true,
      targetAlias: "glm-5.3",
      sampleBps: 10_000,
      perRequestCapMicrousd: 1_000_000,
      dailyCapMicrousd: 2_000_000,
    },
  });
  return seedKey(h.d1, projectId);
}

describe("Stage 3 primary-path producer", () => {
  it("enqueues after selection without changing the successful primary", async () => {
    const key = await shadowKey("p-stage3-enqueue");
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "classification" },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(h.queue.messages).toHaveLength(1));
    expect(h.queue.messages[0]?.project_id).toBe("p-stage3-enqueue");
    expect(h.queue.messages[0]?.shadow_alias).toBe("glm-5.3");
  });

  it("swallows Queue rejection and returns the primary unchanged", async () => {
    const key = await shadowKey("p-stage3-queue-fail");
    h.queue.error = new Error("queue unavailable");
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "classification" },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("completion");
    expect(h.queue.messages).toHaveLength(0);
  });

  it("serves an oversized Queue envelope without shadowing it", async () => {
    h = makeEnv({ ROUTER_MAX_BODY_BYTES: "200000" });
    const key = await shadowKey("p-stage3-oversize");
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "classification" },
      messages: [{ role: "user", content: "x".repeat(121_000) }],
    });
    expect(res.status).toBe(200);
    await Promise.resolve();
    expect(h.queue.messages).toHaveLength(0);
  });

  it("normalizes incomplete project opt-in to disabled", async () => {
    const projectId = await seedProject(h.d1, {
      id: "p-stage3-invalid-config",
      shadow: { enabled: true, sampleBps: 10_000 },
    });
    const key = await seedKey(h.d1, projectId);
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      router: { task: "classification" },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.status).toBe(200);
    expect(h.queue.messages).toHaveLength(0);
  });
});

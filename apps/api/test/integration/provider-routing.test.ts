import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  adminRequest,
  chatRequest,
  makeEnv,
  readJson,
  seedKey,
  seedProject,
  type TestHarness,
} from "../helpers";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  h = makeEnv();
});

describe("project provider routing", () => {
  it("updates an audited static provider pin and applies it to inference", async () => {
    const projectId = await seedProject(h.d1);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    const inferenceKey = await seedKey(h.d1, projectId);

    const update = await adminRequest(h.env, adminKey, "/provider-routing", {
      method: "POST",
      body: JSON.stringify({
        mode: "pinned",
        pinnedProvider: "parasail",
        allowFallbacks: true,
        zdr: false,
        dataCollection: "deny",
        reason: "reproducible provider benchmark",
      }),
    });
    expect(update.status).toBe(200);

    const current = await readJson<{
      config: { mode: string; pinnedProvider: string | null; allowFallbacks: boolean };
      audit: unknown[];
    }>(await adminRequest(h.env, adminKey, "/provider-routing"));
    expect(current.config).toMatchObject({
      mode: "pinned",
      pinnedProvider: "parasail",
      allowFallbacks: false,
    });
    expect(current.audit).toHaveLength(1);

    const response = await chatRequest(h.env, inferenceKey, {
      model: "glm-5.3",
      messages: [{ role: "user", content: "provider pin test" }],
    });
    expect(response.status).toBe(200);
    await response.text();
    const forwarded = JSON.parse(h.upstream.calls[0].body) as Record<string, unknown>;
    expect(forwarded.provider).toEqual({
      allow_fallbacks: false,
      data_collection: "deny",
      order: ["parasail"],
      only: ["parasail"],
    });
  });

  it("rejects caller steering and invalid pinned configuration", async () => {
    const projectId = await seedProject(h.d1);
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    const inferenceKey = await seedKey(h.d1, projectId);
    const invalid = await adminRequest(h.env, adminKey, "/provider-routing", {
      method: "POST",
      body: JSON.stringify({
        mode: "pinned",
        pinnedProvider: null,
        allowFallbacks: false,
        zdr: false,
        dataCollection: "allow",
        reason: "invalid test",
      }),
    });
    expect(invalid.status).toBe(400);

    const steered = await chatRequest(h.env, inferenceKey, {
      model: "glm-5.3",
      messages: [{ role: "user", content: "cannot steer" }],
      provider: { sort: "latency" },
    });
    expect(steered.status).toBe(400);
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("persists soft performance floors and forwards them server-side", async () => {
    const projectId = await seedProject(h.d1, { id: "p-provider-performance" });
    const adminKey = await seedKey(h.d1, projectId, { role: "admin" });
    const inferenceKey = await seedKey(h.d1, projectId);
    const update = await adminRequest(h.env, adminKey, "/provider-routing", {
      method: "POST",
      body: JSON.stringify({
        mode: "lowest_cost",
        pinnedProvider: null,
        allowFallbacks: true,
        zdr: false,
        dataCollection: "allow",
        preferredMaxLatencySeconds: 2.5,
        preferredMinThroughput: 80,
        reason: "prefer cheap endpoints inside interactive latency floor",
      }),
    });
    expect(update.status).toBe(200);
    const response = await chatRequest(h.env, inferenceKey, {
      model: "glm-5.3",
      messages: [{ role: "user", content: "provider floor test" }],
    });
    expect(response.status).toBe(200);
    await response.text();
    const forwarded = JSON.parse(h.upstream.calls[0].body) as { provider: unknown };
    expect(forwarded.provider).toEqual({
      allow_fallbacks: true,
      data_collection: "allow",
      sort: "price",
      preferred_max_latency: { p90: 2.5 },
      preferred_min_throughput: { p50: 80 },
    });
  });
});

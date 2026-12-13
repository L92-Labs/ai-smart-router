import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_POOLS } from "@ai-smart-router/shared";
import { staticCatalog, catalogCostUsd } from "../../src/catalog/catalog";
import { scopeModelPool } from "../../src/catalog/pools";
import { UpstreamCallError } from "../../src/providers/types";
import * as adaptive from "../../src/adaptive/runtime";
import * as experiments from "../../src/experiments/assign";
import { chatRequest, makeEnv, request, seedKey, seedProject } from "../helpers";

const all = staticCatalog.enabledEntries().map((entry) => entry.alias);
const messages = [{ role: "user", content: "Say hello" }];
afterEach(() => vi.restoreAllMocks());
async function fixture(overrides = {}, allowlist: readonly string[] = all) {
  const h = makeEnv(overrides);
  const project = await seedProject(h.d1, { id: "demo", allowlist });
  const key = await seedKey(h.d1, project);
  return { ...h, key };
}

describe("model pool isolation", () => {
  it.each([
    ["glm", "glm-5.3-flash", "glm-5.3"],
    ["openai", "gpt-6-luna", "gpt-6.2-astra"],
    ["anthropic", "claude-haiku-4.5", "claude-fable-5.1"],
  ] as const)("%s chooses efficient and frontier tiers by complexity", async (pool, efficient, frontier) => {
    const h = await fixture();
    for (const [complexity, expected] of [["simple", efficient], ["complex", frontier]]) {
      const res = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool, complexity } });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-router-model")).toBe(expected);
      expect(res.headers.get("x-router-pool")).toBe(pool);
      expect(res.headers.get("x-router-adaptive")).toBe("none");
      await res.text();
    }
  });

  it.each(["glm", "openai", "anthropic"] as const)("%s retryable failures never escape the pool", async (pool) => {
    const h = await fixture();
    h.upstream.behavior = () => { throw new UpstreamCallError("router_upstream_failure", "test 429", { upstreamStatus: 429, retryable: true }); };
    const res = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.upstream.calls.length).toBeGreaterThan(1);
    expect(h.upstream.calls.length).toBeLessThanOrEqual(3);
    const models = MODEL_POOLS[pool].aliases.map((alias) => staticCatalog.byAlias(alias)!.provider.upstreamModel);
    for (const call of h.upstream.calls) expect(models).toContain((JSON.parse(call.body) as { model: string }).model);
  });

  it.each(["glm", "openai", "anthropic"] as const)("%s kill switch uses its configured baseline", async (pool) => {
    const h = await fixture({ ROUTER_KILL_SWITCH: "on" });
    const res = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-model")).toBe(MODEL_POOLS[pool].baseline);
    expect(h.upstream.calls).toHaveLength(1);
    await res.text();
  });

  it("denies empty intersections and explicit models outside the pool without upstream calls", async () => {
    const h = await fixture({}, ["glm-5.3"]);
    for (const model of ["auto", "glm-5.3"]) {
      const res = await chatRequest(h.env, h.key, { model, messages, router: { pool: "openai" } });
      expect(res.status).toBe(403);
    }
    expect(h.upstream.calls).toHaveLength(0);
    expect(scopeModelPool("all", ["glm-5.3"], "glm-5.3").allowlist).toEqual(new Set(["glm-5.3"]));
  });

  it("invalid pools fail validation", async () => {
    const h = await fixture();
    const res = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool: "untrusted" } });
    expect(res.status).toBe(400);
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("persists an audited project default without overriding explicit callers", async () => {
    const h = await fixture();
    const adminKey = await seedKey(h.d1, "demo", { role: "admin" });
    const setDefault = await request(h.env, "/v1/admin/project/default-pool", {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ pool: "glm", reason: "Optimize routine work" }),
    });
    expect(setDefault.status).toBe(200);
    expect(await setDefault.json()).toEqual({ pool: "glm", changed: true });
    expect(h.d1.poolAudit).toMatchObject([{ old_pool: "all", new_pool: "glm", reason: "Optimize routine work" }]);
    const inherited = await chatRequest(h.env, h.key, { model: "auto", messages });
    expect(inherited.headers.get("x-router-pool")).toBe("glm");
    const overridden = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool: "openai" } });
    expect(overridden.headers.get("x-router-pool")).toBe("openai");
    const replay = await request(h.env, "/v1/admin/project/default-pool", {
      method: "POST", headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ pool: "glm", reason: "No change" }),
    });
    expect(await replay.json()).toEqual({ pool: "glm", changed: false });
    expect(h.d1.poolAudit).toHaveLength(1);
  });

  it("rejects a default pool when its baseline is not permitted", async () => {
    const h = await fixture({}, ["glm-5.3", "gpt-6-luna"]);
    const adminKey = await seedKey(h.d1, "demo", { role: "admin" });
    const res = await request(h.env, "/v1/admin/project/default-pool", {
      method: "POST", headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ pool: "openai", reason: "Try OpenAI" }),
    });
    expect(res.status).toBe(403);
    expect(h.d1.poolAudit).toHaveLength(0);
  });

  it("named pools request only pool-scoped learning and resolve their own experiment cohort", async () => {
    const learning = vi.spyOn(adaptive, "resolveAdaptiveOverlay").mockResolvedValue({ active: false });
    const cohort = vi.spyOn(experiments, "resolveRequestExperiment").mockResolvedValue(null);
    const h = await fixture();
    const scoped = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool: "openai" } });
    expect(scoped.status).toBe(200);
    await scoped.text();
    expect(learning).toHaveBeenCalledOnce();
    expect(learning).toHaveBeenCalledWith(expect.objectContaining({ pool: "openai" }));
    expect(cohort).toHaveBeenCalledOnce();
    expect(cohort).toHaveBeenCalledWith(expect.objectContaining({ pool: "openai" }));
    const unrestricted = await chatRequest(h.env, h.key, { model: "auto", messages });
    expect(unrestricted.status).toBe(200);
    await unrestricted.text();
    expect(learning).toHaveBeenCalledTimes(2);
    expect(learning).toHaveBeenLastCalledWith(expect.objectContaining({ pool: "all" }));
    expect(cohort).toHaveBeenCalledTimes(2);
    expect(cohort).toHaveBeenLastCalledWith(expect.objectContaining({ pool: "all" }));
  });

  it("missing pool baseline fails closed under the kill switch", async () => {
    const h = await fixture({ ROUTER_KILL_SWITCH: "on" }, ["gpt-6-luna", "glm-5.3"]);
    const res = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool: "openai" } });
    expect(res.status).toBe(403);
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("Jev can raise complexity inside a pool, never select another family", async () => {
    const run = vi.fn().mockResolvedValue({ answers: { complexity: { type: "score", score: 2, confidence: 0.99 } } });
    const h = await fixture({ AI: { run }, ROUTER_JEV_MODE: "escalate", ROUTER_JEV_PROJECTS: "demo" });
    const res = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool: "openai" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-jev")).toBe("accepted");
    expect(res.headers.get("x-router-model")).toBe("gpt-6.2-astra");
    await res.text();
  });

  it("session reuse is separated across pools", async () => {
    const h = await fixture();
    for (const pool of ["glm", "openai", "anthropic"] as const) {
      const res = await chatRequest(h.env, h.key, { model: "auto", messages, router: { pool, session_id: "same-session", complexity: "simple" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-router-reason")).not.toBe("affinity_reuse");
      expect(MODEL_POOLS[pool].aliases).toContain(res.headers.get("x-router-model"));
      await res.text();
    }
  });

  it("Responses preserves the pool constraint", async () => {
    const h = await fixture();
    h.upstream.behavior = () => Response.json({ choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] });
    const res = await request(h.env, "/v1/responses", { method: "POST", headers: { authorization: `Bearer ${h.key}`, "content-type": "application/json" }, body: JSON.stringify({ model: "auto", input: "Say hello", router: { pool: "glm" } }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-pool")).toBe("glm");
    await res.text();
  });

  it("discovery reports permitted members only", async () => {
    const h = await fixture({}, ["glm-5.3-flash"]);
    const res = await request(h.env, "/v1/models", { headers: { authorization: `Bearer ${h.key}` } });
    expect(await res.json()).toMatchObject({ pools: [
      { id: "glm", models: ["glm-5.3-flash"], baseline: null },
      { id: "openai", models: [], baseline: null },
      { id: "anthropic", models: [], baseline: null },
      { id: "mistral", models: [], baseline: null },
    ] });
  });
});

it("prices new OpenAI long contexts at the tier boundary for the whole request", () => {
  const luna = staticCatalog.byAlias("gpt-6-luna")!;
  expect(catalogCostUsd(luna, 271999, 1000)).toBeCloseTo((271999 * 0.1 + 500) / 1e6);
  expect(catalogCostUsd(luna, 272000, 1000)).toBeCloseTo((272000 * 0.2 + 750) / 1e6);
  // gpt-6.2-astra long-context tier: $16/$60 per MTok above 272k input.
  expect(catalogCostUsd(staticCatalog.byAlias("gpt-6.2-astra")!, 300000, 1000)).toBe(4.86);
});

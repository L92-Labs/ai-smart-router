/** Browser contract regression against the real static build; auth/API are mocked. */
import { expect, test } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

let server: Server;
let origin: string;
test.beforeAll(async () => {
  const root = resolve("apps/web/out");
  server = createServer((req, res) => {
    try {
      let path = resolve(root, `.${new URL(req.url!, "http://localhost").pathname}`);
      if (!path.startsWith(root + sep)) throw new Error("outside fixture root");
      if (statSync(path).isDirectory()) path = resolve(path, "index.html");
      res.setHeader("content-type", ({ ".html": "text/html", ".js": "application/javascript", ".css": "text/css" } as Record<string, string>)[extname(path)] ?? "text/plain");
      res.end(readFileSync(path));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture server unavailable");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await new Promise<void>((done) => server.close(() => done())); });

for (const width of [1280, 390]) {
  test(`pool contract selector at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      const project = { id: "demo", name: "Demo", environment: "dev", status: "active", defaultMode: "static:baseline", defaultPool: "all", shadow: null };
      let body: unknown = {};
      if (path === "/api/session") body = { user: { id: "test", name: "Test", email: "test@example.com" }, organizations: [{ id: "test", slug: "test", name: "Test", role: "owner", projects: [project] }] };
      else if (path.endsWith("/summary")) body = { project, acceptedPolicy: null, policies: [], experiments: [], audit: [], poolAudit: [] };
      else if (path.endsWith("/adaptive")) body = { config: { enabled: false }, liveLearning: { effective: false }, promotions: [], runs: [], deployment: null };
      else if (path.endsWith("/activity")) body = { items: [] };
      else if (path.endsWith("/catalog")) body = { snapshot: null, stale: true };
      else if (path.endsWith("/keys")) body = { keys: [] };
      else if (path.endsWith("/provider-routing")) body = { config: { mode: "balanced" }, audit: [] };
      else if (path.endsWith("/credits")) body = { openrouter: { totalCreditsUsd: 25, totalUsageUsd: 12, remainingUsd: 13, keyLimitUsd: null, keyUsageUsd: 12, keyRemainingUsd: null, keyLabel: "smoke" }, openrouterUnavailableReason: null, openaiUsage: null, openaiUnavailableReason: "requires_admin_key", mistralBudget: null, mistralUnavailableReason: "not_configured", zaiQuota: { windows: [{ kind: "weekly", used: 0, limit: 1, remaining: 1, pct: 0, resetAtMs: null }] }, zaiUnavailableReason: null, providers: { openrouter: true, openai: true, anthropic: false, zai: true, mistral: false }, directLanesEnabled: true, decisionModel: { enabled: false, projects: [] }, fetchedAtMs: 1_700_000_000_000, cacheHit: false };
      else if (path.endsWith("/task-routes")) body = { routes: [{ taskKey: "ui-implementation", alias: "claude-opus-5.5", updatedAt: 1_700_000_000_000, updatedBy: "test" }], audit: [] };
      else if (path.endsWith("/routing-profiles")) body = { profiles: [{ profileId: "plan-first", modelPool: "glm", providerPool: ["zai", "openrouter"], isDefault: true, updatedAt: 1_700_000_000_000 }], builtIns: [{ id: "plan-first", modelPool: "glm", providerPool: ["zai", "openrouter"], description: "GLM on the plan", shadowedByCustom: true }, { id: "frontier", modelPool: "anthropic", providerPool: ["anthropic", "openrouter"], description: "Claude family", shadowedByCustom: false }], audit: [], defaultProfileId: "plan-first" };
      await route.fulfill({ json: body });
    });
    await page.goto(`${origin}/projects/demo/`);
    await page.getByRole("link", { name: "Routing", exact: true }).click();
    await page.getByText("Use this contract", { exact: true }).click();
    for (const pool of ["glm", "openai", "anthropic", "all"]) {
      await page.getByLabel("Model pool", { exact: true }).selectOption(pool);
      await expect(page.locator(".request-contract code").last()).toContainText(`"pool": "${pool}"`);
    }
    await page.getByLabel("Model pool", { exact: true }).selectOption("openai");
    await expect(page.getByText(/Learned serving is available only after approval/)).toBeVisible();
    await page.getByLabel("Complexity", { exact: true }).selectOption("complex");
    await expect(page.locator(".request-contract code").last()).toContainText('"complexity": "complex"');
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("operator can save and inspect a project default pool", async ({ page }) => {
  let pool = "all";
  let postedReason = "";
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const project = { id: "demo", name: "Demo", environment: "dev", status: "active", defaultMode: "static:baseline", defaultPool: pool, shadow: null };
    let body: unknown = {};
    if (path === "/api/session") body = { user: { id: "test", name: "Test", email: "test@example.com" }, organizations: [{ id: "test", slug: "test", name: "Test", role: "owner", projects: [project] }] };
    else if (path.endsWith("/summary")) body = { project, acceptedPolicy: null, policies: [], experiments: [], audit: [], poolAudit: pool === "all" ? [] : [{ oldPool: "all", newPool: pool, reason: postedReason, actorPseudonym: "test", createdAt: 1 }] };
    else if (path.endsWith("/project/default-pool")) {
      const input = route.request().postDataJSON() as { pool: string; reason: string };
      pool = input.pool; postedReason = input.reason;
      body = { pool, changed: true };
    } else if (path.endsWith("/adaptive")) body = { config: { enabled: false }, liveLearning: { effective: false }, promotions: [], runs: [], deployment: null };
    else if (path.endsWith("/activity")) body = { items: [] };
    else if (path.endsWith("/catalog")) body = { snapshot: null, stale: true };
    else if (path.endsWith("/keys")) body = { keys: [] };
    else if (path.endsWith("/provider-routing")) body = { config: { mode: "balanced" }, audit: [] };
    else if (path.endsWith("/credits")) body = { openrouter: { totalCreditsUsd: 25, totalUsageUsd: 12, remainingUsd: 13, keyLimitUsd: null, keyUsageUsd: 12, keyRemainingUsd: null, keyLabel: "smoke" }, openrouterUnavailableReason: null, openaiUsage: null, openaiUnavailableReason: "requires_admin_key", mistralBudget: null, mistralUnavailableReason: "not_configured", zaiQuota: { windows: [{ kind: "weekly", used: 0, limit: 1, remaining: 1, pct: 0, resetAtMs: null }] }, zaiUnavailableReason: null, providers: { openrouter: true, openai: false, anthropic: false, zai: true, mistral: false }, directLanesEnabled: true, decisionModel: { enabled: false, projects: [] }, fetchedAtMs: 1_700_000_000_000, cacheHit: false };
    else if (path.endsWith("/task-routes")) body = { routes: [], audit: [] };
    else if (path.endsWith("/routing-profiles")) body = { profiles: [], builtIns: [{ id: "plan-first", modelPool: "glm", providerPool: ["zai", "openrouter"], description: "GLM on the plan", shadowedByCustom: false }], audit: [], defaultProfileId: null };
    await route.fulfill({ json: body });
  });
  await page.goto(`${origin}/projects/demo/`);
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByLabel("Model pool", { exact: true }).selectOption("glm");
  await page.getByLabel("Audit reason", { exact: true }).fill("Routine workload");
  await page.getByRole("button", { name: "Save default pool" }).click();
  await expect(page.getByText("Project default saved.")).toBeVisible();
  await expect(page.getByText("all → glm · Routine workload")).toBeVisible();
  expect(pool).toBe("glm");
  expect(postedReason).toBe("Routine workload");
});

test("operator can activate a named epoch at zero, cap traffic, and revert", async ({ page }) => {
  let active = false;
  let canaryBps = 0;
  const project = { id: "demo", name: "Demo", environment: "dev", status: "active", defaultMode: "static:baseline", defaultPool: "all", shadow: null };
  const config = {
    schema: 1, enabled: true, safeSelector: "static:baseline", minTrainSamples: 20,
    minHoldoutSamples: 20, qualityMargin: 0.05, maxUncertainty: 0.25,
    holdoutBps: 1000, explorationBps: 200, driftMinSamples: 20,
    driftMaxQualityDrop: 0.05, driftMaxErrorDelta: 0.05,
    requiredCostReductionBps: 2000, retentionDays: 30,
  };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let body: unknown = {};
    if (path === "/api/session") body = { user: { id: "test", name: "Test", email: "test@example.com" }, organizations: [{ id: "test", slug: "test", name: "Test", role: "owner", projects: [project] }] };
    else if (path.endsWith("/summary")) body = { project, acceptedPolicy: null, policies: [], experiments: [], audit: [], poolAudit: [] };
    else if (path.endsWith("/adaptive")) body = { config, configUpdatedAt: 1, liveLearning: { environmentAllowed: true, projectEnabled: true, effective: true }, promotions: [], runs: [], deployment: null, drift: null, audit: [] };
    else if (path.endsWith("/pool-serving") && route.request().method() === "GET") {
      const pool = url.searchParams.get("pool");
      body = { pool, deployment: pool === "glm" ? { id: "head-1", runId: "run-1", state: "staged" } : null,
        serving: pool === "glm" && active ? { id: "epoch-1", runId: "run-1", activatedAt: 1 } : null,
        canaryBps: pool === "glm" ? canaryBps : 0, globalEnabled: true, effectiveServing: pool === "glm" && active && canaryBps > 0 };
    } else if (path.endsWith("/pool-serving/activate")) { active = true; body = { ok: true, pool: "glm", servingId: "epoch-1", canaryBps }; }
    else if (path.endsWith("/pool-serving/canary")) { canaryBps = (route.request().postDataJSON() as { canary_bps: number }).canary_bps; body = { ok: true, pool: "glm", canaryBps }; }
    else if (path.endsWith("/pool-serving/revert")) { active = false; canaryBps = 0; body = { ok: true, pool: "glm", state: "reverted", canaryBps }; }
    else if (path.endsWith("/activity")) body = { items: [] };
    else if (path.endsWith("/catalog")) body = { snapshot: null, stale: true };
    else if (path.endsWith("/keys")) body = { keys: [] };
    else if (path.endsWith("/provider-routing")) body = { config: { mode: "balanced" }, audit: [] };
    await route.fulfill({ json: body });
  });
  await page.goto(`${origin}/projects/demo/`);
  await page.getByRole("link", { name: "Learning", exact: true }).click();
  const control = page.locator(".pool-serving");
  await expect(control.getByText("run-1", { exact: true })).toBeVisible();
  await control.locator(".pool-serving-actions form").nth(1).getByLabel("Audit reason").fill("Reviewed holdout");
  await control.getByRole("button", { name: "Activate reviewed epoch" }).click();
  await expect(control.getByText("epoch-1", { exact: true })).toBeVisible();
  await control.getByLabel(/Traffic basis points/).fill("100");
  await control.locator(".pool-serving-actions form").nth(2).getByLabel("Audit reason").fill("One percent canary");
  await control.getByRole("button", { name: "Apply canary limit" }).click();
  await expect(control.getByText("1.00%", { exact: true })).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await control.getByLabel("Revert reason").fill("Stop canary");
  await control.getByRole("button", { name: "Revert named-pool serving" }).click();
  await expect(control.getByText("0.00%", { exact: true })).toBeVisible();
  expect(active).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(control.getByRole("button", { name: "Apply canary limit" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

/** Playground browser contract against the real static build; auth/API are mocked. */
import { expect, test, type Page } from "@playwright/test";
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

interface ChatCall { body: Record<string, unknown>; authorization: string | undefined }

async function mockConsole(page: Page, chat: (call: ChatCall) => { status: number; headers: Record<string, string>; body: string }): Promise<ChatCall[]> {
  const calls: ChatCall[] = [];
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const project = { id: "demo", name: "Demo", environment: "dev", status: "active", defaultMode: "static:baseline", defaultPool: "all", shadow: null };
    if (path.endsWith("/chat/completions")) {
      const call = { body: route.request().postDataJSON() as Record<string, unknown>, authorization: route.request().headers().authorization };
      calls.push(call);
      const reply = chat(call);
      await route.fulfill({ status: reply.status, headers: reply.headers, body: reply.body });
      return;
    }
    let body: unknown = {};
    if (path === "/api/session") body = { user: { id: "test", name: "Test", email: "test@example.com" }, organizations: [{ id: "test", slug: "test", name: "Test", role: "owner", projects: [project] }] };
    else if (path.endsWith("/models")) body = { object: "list", data: [{ id: "glm-5.3-flash" }, { id: "glm-5.3" }, { id: "claude-sonnet-5" }], pools: [{ id: "glm", label: "GLM", models: ["glm-5.3-flash", "glm-5.3"], baseline: "glm-5.3" }, { id: "openai", label: "OpenAI", models: [], baseline: null }, { id: "anthropic", label: "Anthropic", models: ["claude-sonnet-5"], baseline: "claude-sonnet-5" }] };
    else if (path.endsWith("/summary")) body = { project, acceptedPolicy: null, policies: [], experiments: [], audit: [], poolAudit: [] };
    else if (path.endsWith("/adaptive")) body = { config: { enabled: false }, liveLearning: { effective: false }, promotions: [], runs: [], deployment: null };
    else if (path.endsWith("/activity")) body = { items: [] };
    else if (path.endsWith("/catalog")) body = { snapshot: null, stale: true };
    else if (path.endsWith("/keys")) body = { keys: [] };
    else if (path.endsWith("/provider-routing")) body = { config: { mode: "balanced" }, audit: [] };
    else if (path.endsWith("/routing-profiles")) body = { profiles: [{ profileId: "plan-first", modelPool: "glm", providerPool: ["zai", "openrouter"], isDefault: true, updatedAt: 1_700_000_000_000 }], builtIns: [{ id: "frontier", modelPool: "anthropic", providerPool: ["anthropic", "openrouter"], description: "Claude family", shadowedByCustom: false }], audit: [], defaultProfileId: "plan-first" };
    await route.fulfill({ json: body });
  });
  return calls;
}

const ROUTER_HEADERS = {
  "content-type": "text/event-stream",
  "x-router-request-id": "req_playground_1",
  "x-router-model": "glm-5.3-flash",
  "x-router-lane": "zai",
  "x-router-pool": "glm",
  "x-router-profile": "plan-first",
  "x-router-mode": "balance",
  "x-router-policy-version": "v2",
  "x-router-cache-status": "skip",
  "x-router-fallback-count": "0",
  "x-router-reason": "mode_scored",
};

function sse(...contents: string[]): string {
  return contents.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`).join("")
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
}

for (const width of [1280, 390]) {
  test(`playground streams a routed reply at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const calls = await mockConsole(page, () => ({ status: 200, headers: ROUTER_HEADERS, body: sse("Here is **bold** and ", "`code`.\n\n- one\n- two") }));
    await page.goto(`${origin}/projects/demo/#playground`);
    await expect(page.getByRole("heading", { name: "Playground", level: 1 })).toBeVisible();

    await page.locator(".playground-seg label", { hasText: "Pool" }).click();
    await page.locator("#playground-pool").selectOption("glm");
    await expect(page.locator("#playground-pool option[value=openai]")).toBeDisabled();
    await page.locator(".playground-seg label", { hasText: "Cost" }).click();
    await page.getByLabel(/Routing profile/).selectOption("frontier");
    await page.getByLabel("System prompt").fill("Be brief.");
    await page.getByLabel("Message", { exact: true }).fill("Hello router");
    await page.getByRole("button", { name: "Send" }).click();

    const reply = page.locator(".playground-msg.assistant").last();
    await expect(reply.locator("strong")).toHaveText("bold");
    await expect(reply.locator(".playground-msg-body li")).toHaveCount(2);
    await expect(reply.locator(".playground-meta-line")).toContainText("glm-5.3-flash");
    await expect(reply.locator(".playground-meta-line")).toContainText("zai");
    await expect(reply.locator(".playground-meta-line")).toContainText("v2");
    await reply.getByText("Routing details").click();
    await expect(reply.locator(".playground-meta-grid")).toContainText("req_playground_1");

    expect(calls).toHaveLength(1);
    expect(calls[0].authorization).toBeUndefined();
    expect(calls[0].body).toMatchObject({ model: "auto", stream: true, router: { mode: "cost", pool: "glm", profile: "frontier" }, messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Hello router" }] });
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("playground shows the RouterError envelope and replays only good turns", async ({ page }) => {
  let n = 0;
  const calls = await mockConsole(page, () => {
    n += 1;
    if (n === 1) return { status: 200, headers: ROUTER_HEADERS, body: sse("first answer") };
    return {
      status: 400,
      headers: { "content-type": "application/json", "x-router-request-id": "req_bad" },
      body: JSON.stringify({ error: { type: "router_error", code: "router_validation_failed", message: "unknown routing profile", request_id: "req_bad" } }),
    };
  });
  await page.goto(`${origin}/projects/demo/#playground`);
  await page.locator(".playground-seg label", { hasText: "Model" }).click();
  await page.getByLabel("Model alias").selectOption("claude-sonnet-5");
  const input = page.getByLabel("Message", { exact: true });
  await input.fill("one");
  await input.press("Enter");
  await expect(page.locator(".playground-msg.assistant").first()).toContainText("first answer");
  await input.fill("two");
  await input.press("Enter");
  const alert = page.locator(".playground-msg.assistant.error [role=alert]");
  await expect(alert).toContainText("router_validation_failed");
  await expect(alert).toContainText("unknown routing profile");
  await expect(alert).toContainText("req_bad");

  expect(calls[1].body).toMatchObject({ model: "claude-sonnet-5", messages: [{ role: "user", content: "one" }, { role: "assistant", content: "first answer" }, { role: "user", content: "two" }] });
  expect(calls[1].body.router).toBeUndefined();
});

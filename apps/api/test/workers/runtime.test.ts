/**
 * Workers-runtime smoke/contract suite (Stage 1 platform conformance).
 *
 * Unlike the node-pool suites (unit/integration/bench), these tests run
 * inside workerd through the official Cloudflare Vitest integration
 * (`@cloudflare/vitest-plugin`, the current successor of
 * `@cloudflare/vitest-pool-workers` — both declare peer `vitest ^4.1.0`,
 * compatible with the pinned 4.1.11; the plugin is the package the
 * 2026-08-20 docs use). Bindings come from wrangler.jsonc (env `dev`)
 * with placeholder ids and test-only secrets overridden in
 * `vitest.worker.config.mts`.
 *
 * Coverage, per the Stage-1 conformance pass:
 * - the Worker entrypoint responds (healthz/readyz/root, /v1 envelope);
 * - representative bindings (KV, R2, D1) are exercised for real via
 *   /readyz, and D1 backs real authentication;
 * - streaming and client-cancellation behavior run against the real
 *   adapter with the AI Gateway mocked at the network boundary
 *   (@msw/cloudflare) — no paid/live calls, ever.
 */
import { http, HttpResponse } from "msw";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../../src/index";
import { generateProjectKey } from "../../src/auth/keys";
import type { ProjectRecord } from "../../src/db/repositories";
import { staticCatalog } from "../../src/catalog/catalog";
import { D1PoolDefaultStore } from "../../src/catalog/pool-default";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { extractFeatures } from "../../src/routing/features";
import { planForMode, type EngineInput } from "../../src/routing/engine";
import { buildShadowMessage } from "../../src/shadow/producer";
import { D1ShadowStore } from "../../src/shadow/store";
import { network } from "./network";

/** Stage DDL injected at build time by vitest.worker.config.mts. */
const stage1MigrationSql: string = __STAGE1_MIGRATION_SQL__;
const stage2MigrationSql: string = __STAGE2_MIGRATION_SQL__;
const stage3MigrationSql: string = __STAGE3_MIGRATION_SQL__;

/** Gateway chat URL the adapter must obtain from the Worker AI binding. */
const GATEWAY_CHAT_URL =
  /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/[0-9a-f]{32}\/test-gateway\/openrouter\/v1\/chat\/completions$/;

const SSE_BODY =
  Array.from({ length: 8 }, (_, i) => `data: chunk-${i}\n\n`).join("") + "data: [DONE]\n\n";

/** Split the Stage-1 migration into executable statements (no embedded `;` in this DDL). */
function migrationStatements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
}

async function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://router.test${path}`, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function readJson<T>(response: Response): Promise<T> {
  return response.json<T>();
}

describe("workers runtime smoke/contract (workerd)", () => {
  let key: string;

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // Apply the real Stage 1–3 migrations to the real
    // (miniflare) D1.
    await env.DB.batch(
      [
        ...migrationStatements(stage1MigrationSql),
        ...migrationStatements(stage2MigrationSql),
        ...migrationStatements(stage3MigrationSql),
        ...migrationStatements(__ACTIVITY_BASE_SQL__),
        ...migrationStatements(__PROJECT_DEFAULT_POOL_SQL__),
        ...migrationStatements(__ACTIVITY_POOL_SQL__),
      ].map(
        (stmt) => env.DB.prepare(stmt),
      ),
    );

    // Seed one project + key with the production hashing functions
    // (Web Crypto inside workerd), exactly like the integration fakes.
    const generated = await generateProjectKey();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO projects (id, name, environment, status, default_mode, allowed_models, daily_request_limit, created_at)
         VALUES ('p-runtime', 'p-runtime', 'dev', 'active', 'static:baseline', ?, 0, 1700000000000)`,
      ).bind(JSON.stringify(["glm-5.3", "glm-5.3-flash"])),
      env.DB.prepare(
        `INSERT INTO api_keys (id, prefix, key_salt, key_hash, project_id, role, status, created_at)
         VALUES (?, ?, ?, ?, 'p-runtime', 'inference', 'active', 1700000000000)`,
      ).bind(`key-${generated.prefix}`, generated.prefix, generated.salt, generated.hash),
    ]);
    key = generated.full;
  });

  it("entrypoint: /healthz is live and dependency-free", async () => {
    const res = await fetchWorker("/healthz");
    expect(res.status).toBe(200);
    const body = await readJson<{ ok?: boolean }>(res);
    expect(body.ok).toBe(true);
  });

  it("pool migration is idempotent and widens only dev demo", async () => {
    const original = '["glm-5.3","custom-existing"]';
    await env.DB.prepare(`INSERT INTO projects (id,name,environment,status,default_mode,allowed_models,daily_request_limit,created_at)
      VALUES ('demo','demo','dev','active','static:baseline',?,0,0)`).bind(original).run();
    const migrate = () => env.DB.batch(migrationStatements(__POOL_MIGRATION_SQL__).map((sql) => env.DB.prepare(sql)));
    await migrate();
    await migrate();
    const row = await env.DB.prepare("SELECT allowed_models FROM projects WHERE id='demo'").first<{ allowed_models: string }>();
    const aliases = JSON.parse(row!.allowed_models) as string[];
    expect(aliases).toHaveLength(9);
    expect(aliases).toContain("custom-existing");
    expect(aliases).toContain("gpt-6.2-astra");
    expect((await env.DB.prepare("SELECT allowed_models FROM projects WHERE id='p-runtime'").first<{ allowed_models: string }>())!.allowed_models).toBe('["glm-5.3","glm-5.3-flash"]');
    await env.DB.prepare("UPDATE projects SET environment='prod', allowed_models=? WHERE id='demo'").bind(original).run();
    await migrate();
    expect((await env.DB.prepare("SELECT allowed_models FROM projects WHERE id='demo'").first<{ allowed_models: string }>())!.allowed_models).toBe(original);
    await env.DB.prepare("DELETE FROM projects WHERE id='demo'").run();
  });

  it("entrypoint: /readyz probes the real KV, R2, and D1 bindings", async () => {
    const res = await fetchWorker("/readyz");
    expect(res.status).toBe(200);
    const body = await readJson<{
      ok?: boolean;
      probes?: Array<{ name: string; ok: boolean }>;
    }>(res);
    expect(body.ok).toBe(true);
    expect(body.probes?.map((p) => p.name).sort()).toEqual(["d1", "kv", "r2"]);
    expect(body.probes?.every((p) => p.ok)).toBe(true);
  });

  it("activity pool migration adds a constrained, indexed column", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(request_activity)").all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toContain("pool");
    const indexes = await env.DB.prepare("PRAGMA index_list(request_activity)").all<{ name: string }>();
    expect(indexes.results.map((index) => index.name)).toContain("idx_request_activity_project_pool_created");
  });

  it("project default pool migration and audit are transactional in real D1", async () => {
    const store = new D1PoolDefaultStore(env.DB);
    const original = await env.DB.prepare("SELECT default_pool FROM projects WHERE id='p-runtime'")
      .first<{ default_pool: string }>();
    expect(original?.default_pool).toBe("all");
    expect(await store.update({ projectId: "p-runtime", pool: "glm", actorPseudonym: "operator", reason: "Prefer GLM", nowMs: 1 })).toBe(true);
    expect(await store.update({ projectId: "p-runtime", pool: "glm", actorPseudonym: "operator", reason: "replay", nowMs: 2 })).toBe(false);
    expect(await store.listAudit("p-runtime")).toMatchObject([{ oldPool: "all", newPool: "glm", reason: "Prefer GLM" }]);
    expect((await env.DB.prepare("SELECT default_pool FROM projects WHERE id='p-runtime'").first<{ default_pool: string }>())?.default_pool).toBe("glm");
    expect(await store.update({ projectId: "p-runtime", pool: "all", actorPseudonym: "operator", reason: "Restore", nowMs: 3 })).toBe(true);
  });

  it("entrypoint: unknown /v1 path returns the stable router envelope", async () => {
    const res = await fetchWorker("/v1/does-not-exist");
    expect(res.status).toBe(404);
    const body = await readJson<{ error?: { code?: string; request_id?: string } }>(res);
    expect(body.error?.code).toBe("router_not_found");
    expect(body.error?.request_id).toMatch(/.+/);
    expect(res.headers.get("x-router-request-id")).toBe(body.error?.request_id);
  });

  it("bindings: D1-backed key auth serves /v1/models scoped to the project", async () => {
    const res = await fetchWorker("/v1/models", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(res.status).toBe(200);
    const body = await readJson<{ object?: string; data?: Array<{ id: string }> }>(res);
    expect(body.object).toBe("list");
    expect(body.data?.map((m) => m.id).sort()).toEqual(["glm-5.3", "glm-5.3-flash"]);
    expect(res.headers.get("x-router-policy-version")).toBe(DEFAULT_POLICY.version);

    const denied = await fetchWorker("/v1/models", {
      headers: { authorization: "Bearer asr_zzzzzzzzzzAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    });
    expect(denied.status).toBe(401);
  });

  it("chat: real adapter against a mocked AI Gateway (non-streaming contract)", async () => {
    let upstreamRequest:
      | {
          authorization: string | null;
          manualGatewayAuthorization: string | null;
          skipCache: string | null;
          model: unknown;
        }
      | undefined;
    network.use(
      http.post(GATEWAY_CHAT_URL, async ({ request }) => {
        const forwarded: unknown = await request.clone().json();
        upstreamRequest = {
          authorization: request.headers.get("authorization"),
          manualGatewayAuthorization: request.headers.get("cf-aig-authorization"),
          skipCache: request.headers.get("cf-aig-skip-cache"),
          model:
            typeof forwarded === "object" && forwarded !== null && "model" in forwarded
              ? forwarded.model
              : undefined,
        };
        return HttpResponse.json({ id: "cmpl-runtime", choices: [] });
      }),
    );

    const res = await fetchWorker("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "auto:balance",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-model")).toBe("glm-5.3-flash");
    expect(res.headers.get("x-router-reason")).toBe("mode_scored");
    expect(res.headers.get("x-router-fallback-count")).toBe("0");
    expect(res.headers.get("x-router-cache-status")).toBe("skip");
    expect(await res.json()).toEqual({ id: "cmpl-runtime", choices: [] });

    // The provider keeps its own token; the AI binding pre-authenticates the
    // gateway, so no manually managed gateway bearer token is sent.
    if (upstreamRequest === undefined) throw new Error("mock gateway did not receive a request");
    expect(upstreamRequest.authorization).toBe("Bearer test-only-openrouter-key");
    expect(upstreamRequest.manualGatewayAuthorization).toBeNull();
    expect(upstreamRequest.skipCache).toBe("true");
    expect(upstreamRequest.model).toBe("z-ai/glm-5.3-flash");
  });

  it("chat: eligible deterministic requests send AI Gateway cache ttl/key headers", async () => {
    let seen:
      | {
          skipCache: string | null;
          cacheTtl: string | null;
          cacheKey: string | null;
        }
      | undefined;
    network.use(
      http.post(GATEWAY_CHAT_URL, async ({ request }) => {
        seen = {
          skipCache: request.headers.get("cf-aig-skip-cache"),
          cacheTtl: request.headers.get("cf-aig-cache-ttl"),
          cacheKey: request.headers.get("cf-aig-cache-key"),
        };
        return HttpResponse.json({ id: "cmpl-runtime-cache", choices: [] });
      }),
    );

    const res = await fetchWorker("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "auto:balance",
        temperature: 0,
        seed: 7,
        router: { task: "classification" },
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-cache-status")).toBe("eligible");
    if (seen === undefined) throw new Error("mock gateway did not receive a request");
    expect(seen.skipCache).toBeNull();
    expect(seen.cacheTtl).toMatch(/^[0-9]+$/);
    expect(Number(seen.cacheTtl)).toBeGreaterThanOrEqual(60);
    expect(Number(seen.cacheTtl)).toBeLessThanOrEqual(2_592_000);
    expect(seen.cacheKey).toMatch(/^[0-9a-f]{48}$/);
  });

  it("chat: upstream 429 falls back before commit", async () => {
    let calls = 0;
    network.use(
      http.post(GATEWAY_CHAT_URL, () => {
        calls += 1;
        if (calls === 1) {
          return HttpResponse.json({ error: "rate limited" }, { status: 429 });
        }
        return HttpResponse.json({ id: "cmpl-runtime-fallback", choices: [] });
      }),
    );

    const res = await fetchWorker("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "auto:balance",
        temperature: 0.3,
        router: { task: "general-generation" },
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(res.headers.get("x-router-fallback-count")).toBe("1");
    expect(res.headers.get("x-router-reason")).toBe("fallback_used");
  });

  it("chat: SSE streams pass through unbuffered with router headers", async () => {
    network.use(
      http.post(GATEWAY_CHAT_URL, () =>
        new HttpResponse(SSE_BODY, {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    const res = await fetchWorker("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "auto:balance",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("x-router-request-id")).toMatch(/.+/);
    const text = await res.text();
    expect(text.startsWith("data: chunk-0")).toBe(true);
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("chat: client cancellation mid-stream does not poison the isolate", async () => {
    const encoder = new TextEncoder();
    network.use(
      http.post(
        GATEWAY_CHAT_URL,
        () =>
          new HttpResponse(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode("data: first\n\n"));
                // Never close: the client will cancel instead.
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      ),
    );

    const res = await fetchWorker("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "auto:balance",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    if (res.body === null) throw new Error("streaming response has no body");
    const reader = res.body.getReader();
    const chunk: unknown = await reader.read();
    if (
      typeof chunk !== "object" ||
      chunk === null ||
      !("value" in chunk) ||
      !(chunk.value instanceof Uint8Array)
    ) {
      throw new Error("stream ended before first byte chunk");
    }
    const value = chunk.value;
    expect(new TextDecoder().decode(value)).toBe("data: first\n\n");
    await reader.cancel();

    // The Worker must keep serving subsequent requests after a cancel.
    const after = await fetchWorker("/healthz");
    expect(after.status).toBe(200);
  });

  it("queue: real D1 claim prevents duplicate billable shadow calls", async () => {
    await env.DB.prepare(
      `UPDATE projects SET shadow_enabled=1, shadow_target_alias='glm-5.3',
         shadow_sample_bps=10000, shadow_per_request_cap_microusd=1000000,
         shadow_daily_cap_microusd=2000000, shadow_capture_content=0,
         shadow_retention_days=30 WHERE id='p-runtime'`,
    ).run();
    const request = {
      model: "auto:balance",
      router: { task: "general-generation" as const },
      messages: [{ role: "user" as const, content: "queue smoke" }],
    };
    const features = extractFeatures({
      request,
      policy: DEFAULT_POLICY,
      routerTotalTimeoutMs: 5_000,
    });
    const engineInput: EngineInput = {
      catalog: staticCatalog,
      policy: DEFAULT_POLICY,
      allowlist: new Set(["glm-5.3", "glm-5.3-flash"]),
      features,
    };
    const primary = planForMode(engineInput, "balance").plan[0];
    if (primary === undefined) throw new Error("runtime primary missing");
    const shadowConfig = {
      enabled: true,
      targetAlias: "glm-5.3",
      sampleBps: 10_000,
      perRequestCapMicrousd: 1_000_000,
      dailyCapMicrousd: 2_000_000,
      captureContent: false,
      retentionDays: 30,
    };
    const project: ProjectRecord = {
      id: "p-runtime",
      name: "p-runtime",
      environment: "dev",
      status: "active",
      defaultMode: "static:baseline",
      defaultPool: "all",
      allowedModels: ["glm-5.3", "glm-5.3-flash"],
      dailyRequestLimit: 0,
      pseudonym: "prj_runtime",
      shadow: shadowConfig,
    };
    const built = await buildShadowMessage({
      env,
      project,
      request,
      requestId: "runtime-shadow-request",
      policyVersion: DEFAULT_POLICY.version,
      engineInput,
      features,
      primary,
      primaryCacheStatus: "skip",
      killSwitch: false,
      nowMs: Date.now(),
    });
    if (built.message === undefined) throw new Error(`runtime shadow skipped: ${built.status}`);

    let upstreamCalls = 0;
    network.use(
      http.post(GATEWAY_CHAT_URL, () => {
        upstreamCalls += 1;
        return HttpResponse.json({
          choices: [{ message: { role: "assistant", content: "shadow" } }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        });
      }),
    );
    let acknowledgements = 0;
    let retries = 0;
    const queueMessage: Message<unknown> = {
      id: "queue-message-1",
      timestamp: new Date(),
      body: built.message,
      attempts: 1,
      ack: () => { acknowledgements += 1; },
      retry: () => { retries += 1; },
    };
    const batch: MessageBatch<unknown> = {
      queue: "ai-smart-router-dev-shadow",
      messages: [queueMessage],
      metadata: { metrics: { backlogCount: 1, backlogBytes: 1_000 } },
      ackAll: () => undefined,
      retryAll: () => undefined,
    };
    await worker.queue(batch, env);
    await worker.queue(batch, env);

    expect(upstreamCalls).toBe(1);
    expect(acknowledgements).toBe(2);
    expect(retries).toBe(0);
    const job = await env.DB.prepare(
      "SELECT state FROM shadow_jobs WHERE id=?1",
    ).bind(built.message.job_id).first<{ state: string }>();
    expect(job?.state).toBe("completed");
    const evaluation = await env.DB.prepare(
      "SELECT shadow_valid FROM evaluations WHERE shadow_job_id=?1",
    ).bind(built.message.job_id).first<{ shadow_valid: number }>();
    expect(evaluation?.shadow_valid).toBe(1);

    const store = new D1ShadowStore(env.DB);
    const conflicting = { ...built.message, job_id: "c".repeat(48) };
    expect(await store.claim(conflicting, 1, Date.now())).toBe(false);

    const stale = {
      ...built.message,
      job_id: "a".repeat(48),
      request_id: "runtime-stale-shadow",
    };
    expect(await store.claim(stale, 1, 1)).toBe(true);
    const scheduledCtx = createExecutionContext();
    worker.scheduled({
      cron: "17 3 * * *",
      scheduledTime: Date.now(),
      noRetry: () => undefined,
    }, env, scheduledCtx);
    await waitOnExecutionContext(scheduledCtx);
    const abandoned = await env.DB.prepare(
      "SELECT state FROM shadow_jobs WHERE id=?1",
    ).bind(stale.job_id).first<{ state: string }>();
    expect(abandoned?.state).toBe("abandoned");
  });

  it("D1 atomically rejects concurrent shadow reservations above the daily cap", async () => {
    const store = new D1ShadowStore(env.DB);
    const results = await Promise.all([
      store.reserveDaily("p-runtime", "2099-01-01", 600, 1_000, Date.now()),
      store.reserveDaily("p-runtime", "2099-01-01", 600, 1_000, Date.now()),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const usage = await env.DB.prepare(
      "SELECT reserved_microusd FROM shadow_usage WHERE project_id=?1 AND day=?2",
    ).bind("p-runtime", "2099-01-01").first<{ reserved_microusd: number }>();
    expect(usage).toEqual({ reserved_microusd: 600 });
  });
});

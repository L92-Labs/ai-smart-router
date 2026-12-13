/**
 * Stage-4 workers-runtime conformance suite (ADR-0010): runs inside
 * workerd against the REAL (miniflare) D1 with migration `0004` applied.
 *
 * Proves on the real engine:
 * - the migration's tables/constraints exist and accept the Stage-4 DML;
 * - publish and rollback are real D1 batch transactions (retire + accept
 *   + audit commit together; the accepted-policy invariant holds);
 * - the scheduled handler stops a breached experiment transactionally
 *   (conditional UPDATE + guarded audit) without breaking Stage-3
 *   retention;
 * - deterministic cohort assignment + feedback ingestion end-to-end.
 */
import { http, HttpResponse } from "msw";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../../src/index";
import { generateProjectKey } from "../../src/auth/keys";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { D1ExperimentStore } from "../../src/experiments/store";
import { network } from "./network";

const stage1MigrationSql: string = __STAGE1_MIGRATION_SQL__;
const stage2MigrationSql: string = __STAGE2_MIGRATION_SQL__;
const stage3MigrationSql: string = __STAGE3_MIGRATION_SQL__;
const stage4MigrationSql: string = __STAGE4_MIGRATION_SQL__;

const GATEWAY_CHAT_URL =
  /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/[0-9a-f]{32}\/test-gateway\/openrouter\/v1\/chat\/completions$/;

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

async function admin(path: string, key: string, method: "GET" | "POST", body?: unknown): Promise<Response> {
  return fetchWorker(`/v1/admin${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
      ...(method === "POST" ? { "x-request-id": `adm-${Math.random().toString(36).slice(2, 8)}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const GUARDRAILS = {
  schema: 1,
  minSample: 20,
  qualityMargin: 0.05,
  maxErrorRateDelta: 0.05,
  maxP95RegressionPct: 20,
  treatmentSpendCapMicrousd: 1_000_000,
};

describe("stage 4 on the workers runtime (real D1)", () => {
  let adminKey: string;
  let inferenceKey: string;
  let feedbackKey: string;
  /** The running experiment created by the cohorts test, reused by the
   *  scheduled-stop test (one running experiment per project). */
  let runtimeExperimentId: string | null = null;
  const projectId = "p-s4-runtime";

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await env.DB.batch(
      [
        ...migrationStatements(stage1MigrationSql),
        ...migrationStatements(stage2MigrationSql),
        ...migrationStatements(stage3MigrationSql),
        ...migrationStatements(stage4MigrationSql),
        ...migrationStatements(__EXPERIMENT_POOL_SQL__),
        ...migrationStatements(__PROJECT_DEFAULT_POOL_SQL__),
      ].map((stmt) => env.DB.prepare(stmt)),
    );

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO projects (id, name, environment, status, default_mode, allowed_models, daily_request_limit, created_at)
         VALUES (?, 'p-s4-runtime', 'dev', 'active', 'static:baseline', ?, 0, 1700000000000)`,
      ).bind(projectId, JSON.stringify(["glm-5.3", "glm-5.3-flash"])),
    ]);
    for (const role of ["admin", "inference", "feedback"]) {
      const generated = await generateProjectKey();
      await env.DB.prepare(
        `INSERT INTO api_keys (id, prefix, key_salt, key_hash, project_id, role, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', 1700000000000)`,
      ).bind(`key-${generated.prefix}`, generated.prefix, generated.salt, generated.hash, projectId, role).run();
      if (role === "admin") adminKey = generated.full;
      if (role === "inference") inferenceKey = generated.full;
      if (role === "feedback") feedbackKey = generated.full;
    }
  });

  it("migration 0004 enforces the control selector and allocation constraints", async () => {
    // Treatment FK + control CHECK + allocation bounds are enforced by D1.
    const guardrailsText = JSON.stringify(GUARDRAILS);
    const bad = await env.DB.prepare(
      `INSERT INTO experiments (id, project_id, name, state, scope, control_selector,
         treatment_policy_version, treatment_policy_hash, allocation_bps, guardrails,
         created_by_key_id, created_at, updated_at)
       VALUES ('e-bad', ?, 'bad', 'draft', 'request', 'glm-5.3', 'v2', ?, 5000, ?, NULL, 1, 1)`,
    ).bind(projectId, "0".repeat(64), guardrailsText).run().catch((err: Error) => err);
    expect(bad).toBeInstanceOf(Error);

    const outOfBounds = await env.DB.prepare(
      `INSERT INTO experiments (id, project_id, name, state, scope, control_selector,
         treatment_policy_version, treatment_policy_hash, allocation_bps, guardrails,
         created_by_key_id, created_at, updated_at)
       VALUES ('e-bps', ?, 'bps', 'draft', 'request', 'static:baseline', 'v2', ?, 10000, ?, NULL, 1, 1)`,
    ).bind(projectId, "0".repeat(64), guardrailsText).run().catch((err: Error) => err);
    expect(outOfBounds).toBeInstanceOf(Error);
  });

  it("publish and rollback are real D1 batch transactions", async () => {
    // Seed an accepted v2 (canonical text + hash computed in workerd).
    const draftV3 = await admin("/policies", adminKey, "POST", {
      policy: { ...DEFAULT_POLICY, version: "v3" },
      reason: "runtime draft v3",
    });
    expect(draftV3.status).toBe(201);
    const publishV3 = await admin("/policies/v3/publish", adminKey, "POST", { reason: "runtime publish v3" });
    expect(publishV3.status).toBe(200);

    const accepted = await env.DB.prepare(
      `SELECT version FROM policies WHERE project_id = ?1 AND status = 'accepted'`,
    ).bind(projectId).first<{ version: string }>();
    expect(accepted?.version).toBe("v3");

    // Second publish of the same draft must fail (now accepted, not draft)
    // and leave exactly one accepted policy behind.
    const republish = await admin("/policies/v3/publish", adminKey, "POST", { reason: "again" });
    expect(republish.status).toBe(403);
    const acceptedCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM policies WHERE project_id = ?1 AND status = 'accepted'`,
    ).bind(projectId).first<{ n: number }>();
    expect(acceptedCount?.n).toBe(1);

    // v2 never existed here; create + publish v4, then roll back to v3.
    const draftV4 = await admin("/policies", adminKey, "POST", {
      policy: { ...DEFAULT_POLICY, version: "v4" },
      reason: "runtime draft v4",
    });
    expect(draftV4.status).toBe(201);
    const publishV4 = await admin("/policies/v4/publish", adminKey, "POST", { reason: "runtime publish v4" });
    expect(publishV4.status).toBe(200);

    const rollback = await admin("/policies/v3/rollback", adminKey, "POST", { reason: "runtime rollback" });
    expect(rollback.status).toBe(200);
    const statuses = await env.DB.prepare(
      `SELECT version, status FROM policies WHERE project_id = ?1 ORDER BY version`,
    ).bind(projectId).all<{ version: string; status: string }>();
    const map = new Map(statuses.results.map((row) => [row.version, row.status]));
    expect(map.get("v3")).toBe("accepted");
    expect(map.get("v4")).toBe("retired");

    const audit = await env.DB.prepare(
      `SELECT action, before_hash, after_hash FROM audit_events
       WHERE project_id = ?1 AND action IN ('policy_published','policy_rollback')
       ORDER BY created_at ASC`,
    ).bind(projectId).all<{ action: string; before_hash: string | null; after_hash: string | null }>();
    expect(audit.results.map((row) => row.action)).toEqual([
      "policy_published",
      "policy_published",
      "policy_rollback",
    ]);
    for (const row of audit.results) {
      expect(row.after_hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("deterministic cohorts serve chat on real D1 and feedback closes the loop", async () => {
    network.use(
      http.post(GATEWAY_CHAT_URL, () =>
        HttpResponse.json({ id: "cmpl-s4", choices: [{ message: { role: "assistant", content: "ok" } }] }),
      ),
    );

    const created = await admin("/experiments", adminKey, "POST", {
      name: "runtime exp",
      scope: "request",
      treatment_policy_version: "v3",
      allocation_bps: 5000,
      guardrails: GUARDRAILS,
      reason: "runtime experiment",
    });
    expect(created.status).toBe(201);
    const experimentId = (await created.json<{ experiment: { id: string } }>()).experiment.id;
    const started = await admin(`/experiments/${experimentId}/start`, adminKey, "POST", { reason: "go" });
    expect(started.status).toBe(200);
    const store = new D1ExperimentStore(env.DB);
    expect((await store.findRunning(projectId, "all"))?.id).toBe(experimentId);
    expect(await store.findRunning(projectId, "glm")).toBeNull();

    const named = await admin("/experiments", adminKey, "POST", {
      name: "named pool draft",
      pool: "glm",
      scope: "request",
      treatment_policy_version: "v3",
      allocation_bps: 5000,
      guardrails: GUARDRAILS,
      reason: "verify pool persistence",
    });
    expect(named.status).toBe(201);
    const namedId = (await named.json<{ experiment: { id: string; pool: string } }>()).experiment.id;
    expect((await store.find(namedId))?.pool).toBe("glm");

    // A second draft cannot start while this project has a running
    // experiment; the guarded D1 batch returns a policy conflict, not 500.
    const second = await admin("/experiments", adminKey, "POST", {
      name: "second runtime exp",
      scope: "request",
      treatment_policy_version: "v3",
      allocation_bps: 5000,
      guardrails: GUARDRAILS,
      reason: "second runtime experiment",
    });
    expect(second.status).toBe(201);
    const secondId = (await second.json<{ experiment: { id: string } }>()).experiment.id;
    const secondStart = await admin(`/experiments/${secondId}/start`, adminKey, "POST", {
      reason: "must conflict",
    });
    expect(secondStart.status).toBe(403);
    const directStart = await new D1ExperimentStore(env.DB).start(
      {
        id: "audit-second-start-guard",
        projectId,
        actorKeyId: null,
        actorPseudonym: "runtime-test",
        action: "experiment_started",
        targetType: "experiment",
        targetId: secondId,
        beforeHash: null,
        afterHash: null,
        reason: "direct guarded start",
        createdAt: Date.now(),
      },
      Date.now(),
    );
    expect(directStart).toBe(false);
    const secondAudit = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM audit_events WHERE id = 'audit-second-start-guard'`,
    ).first<{ n: number }>();
    expect(secondAudit?.n).toBe(0);

    // Request-scope assignment uses a server-owned random subject. Caller
    // request ids identify observations but cannot pre-compute an arm.
    const observed = new Map<"control" | "treatment", string>();
    for (let i = 0; i < 64 && observed.size < 2; i += 1) {
      const callerRequestId = `s4-caller-${i}`;
      const response = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${inferenceKey}`,
          "x-request-id": callerRequestId,
        },
        body: JSON.stringify({
          model: "auto:balance",
          router: { task: "general-generation" },
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(response.status).toBe(200);
      const marker = response.headers.get("x-router-experiment");
      const cohort = marker?.endsWith(":treatment") ? "treatment" : "control";
      expect(marker).toBe(`${experimentId}:${cohort}`);
      expect(response.headers.get("x-router-model")).toBe(
        cohort === "treatment" ? "glm-5.3-flash" : "glm-5.3",
      );
      await response.text();
      if (!observed.has(cohort)) observed.set(cohort, callerRequestId);
    }
    expect([...observed.keys()].sort()).toEqual(["control", "treatment"]);
    const controlId = observed.get("control");
    if (controlId === undefined) throw new Error("control observation missing");

    // Observations persist asynchronously (waitUntil completes above).
    const observations = await env.DB.prepare(
      `SELECT cohort FROM experiment_observations WHERE experiment_id = ?1 ORDER BY cohort`,
    ).bind(experimentId).all<{ cohort: string }>();
    expect([...new Set(observations.results.map((row) => row.cohort))].sort()).toEqual([
      "control",
      "treatment",
    ]);

    const feedback = await fetchWorker("/v1/router/feedback", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${feedbackKey}`,
      },
      body: JSON.stringify({
        request_id: controlId,
        signal_type: "thumbs",
        reward: 1,
        validator_version: "runtime-v1",
      }),
    });
    expect(feedback.status).toBe(202);
    const replay = await fetchWorker("/v1/router/feedback", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${feedbackKey}`,
      },
      body: JSON.stringify({
        request_id: controlId,
        signal_type: "thumbs",
        reward: 1,
        validator_version: "runtime-v1",
      }),
    });
    expect(replay.status).toBe(200);

    runtimeExperimentId = experimentId;
  });

  it("scheduled handler stops a breached experiment transactionally", async () => {
    // Reuse the still-running experiment from the cohorts test: the
    // partial unique index allows at most one running per project.
    if (runtimeExperimentId === null) throw new Error("cohorts test did not run first");
    const experimentId = runtimeExperimentId;
    const state = await env.DB.prepare(`SELECT state FROM experiments WHERE id = ?1`)
      .bind(experimentId).first<{ state: string }>();
    if (state?.state !== "running") throw new Error(`expected running, got ${state?.state}`);

    // Seed breach evidence: both arms at min sample; treatment p95 regresses.
    const stmts = [];
    for (let i = 0; i < 20; i += 1) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO experiment_observations (
             experiment_id, request_id, project_id, cohort, policy_version, model_alias,
             task_class, success, error_code, duration_ms, estimated_microusd, created_at
           ) VALUES (?1, ?2, ?3, 'control', 'v3', 'glm-5.3', 'general-generation', 1, NULL, 100, 100, ?4)`,
        ).bind(experimentId, `sc-${i}`, projectId, 1_700_000_000_000 + i),
        env.DB.prepare(
          `INSERT INTO experiment_observations (
             experiment_id, request_id, project_id, cohort, policy_version, model_alias,
             task_class, success, error_code, duration_ms, estimated_microusd, created_at
           ) VALUES (?1, ?2, ?3, 'treatment', 'v3', 'glm-5.3-flash', 'general-generation', 1, NULL, 500, 100, ?4)`,
        ).bind(experimentId, `st-${i}`, projectId, 1_700_000_000_000 + i),
      );
    }
    await env.DB.batch(stmts);

    const scheduledCtx = createExecutionContext();
    worker.scheduled(
      { cron: "17 3 * * *", scheduledTime: Date.now(), noRetry: () => undefined },
      env,
      scheduledCtx,
    );
    await waitOnExecutionContext(scheduledCtx);

    const stopped = await env.DB.prepare(
      `SELECT state, stopped_reason FROM experiments WHERE id = ?1`,
    ).bind(experimentId).first<{ state: string; stopped_reason: string }>();
    expect(stopped?.state).toBe("stopped");
    expect(stopped?.stopped_reason).toContain("p95_latency_regression");

    const audit = await env.DB.prepare(
      `SELECT actor_pseudonym, action, reason FROM audit_events
       WHERE project_id = ?1 AND action = 'guardrail_autostop' AND target_id = ?2`,
    ).bind(projectId, experimentId).first<{ actor_pseudonym: string; action: string; reason: string }>();
    expect(audit?.actor_pseudonym).toBe("system");
    expect(audit?.reason).toContain("p95_latency_regression");

    // Second sweep run is idempotent (no duplicate audit rows).
    const sweepCtx = createExecutionContext();
    worker.scheduled(
      { cron: "17 3 * * *", scheduledTime: Date.now(), noRetry: () => undefined },
      env,
      sweepCtx,
    );
    await waitOnExecutionContext(sweepCtx);
    const auditCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM audit_events
       WHERE project_id = ?1 AND action = 'guardrail_autostop' AND target_id = ?2`,
    ).bind(projectId, experimentId).first<{ n: number }>();
    expect(auditCount?.n).toBe(1);
  });
});

/** Stage-5 real-workerd/D1 conformance (ADR-0011). */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../../src/index";
import { generateProjectKey } from "../../src/auth/keys";
import { D1AdaptiveStore } from "../../src/adaptive/store";
import { resolveAdaptiveOverlay } from "../../src/adaptive/runtime";
import { holdoutBucket, poolCanaryBucket } from "../../src/adaptive/explore";
import { segmentComponents, segmentKey } from "../../src/adaptive/segments";
import { extractFeatures } from "../../src/routing/features";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { evaluateDeploymentDrift } from "../../src/adaptive/drift";
import { claimAdaptiveRun, loadEvidenceForRun } from "../../src/adaptive/training";
import { validateStage4Evidence } from "../../src/adaptive/admin";
import { serializeCostLedger, buildCostLedger } from "../../src/adaptive/cost";
import type { AdaptiveSegmentRouteRow } from "../../src/adaptive/types";

const migrations = [
  __STAGE1_MIGRATION_SQL__,
  __STAGE2_MIGRATION_SQL__,
  __STAGE3_MIGRATION_SQL__,
  __STAGE4_MIGRATION_SQL__,
  __STAGE5_MIGRATION_SQL__,
  __ADAPTIVE_OBSERVATION_POOL_SQL__,
  __EXPERIMENT_POOL_SQL__,
  __ADAPTIVE_RUN_POOL_SQL__,
  __MODEL_POOL_PROMOTIONS_SQL__,
  __ADAPTIVE_POOL_DEPLOYMENTS_SQL__,
  __ADAPTIVE_OUTCOME_POOL_SQL__,
  __PROJECT_DEFAULT_POOL_SQL__,
];

function statements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function applyMigrationWithTriggers(sql: string): Promise<void> {
  const withoutComments = sql.split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const [ordinarySql, ...triggers] = withoutComments.split(/(?=CREATE TRIGGER)/);
  await env.DB.batch(statements(ordinarySql ?? "").map((part) => env.DB.prepare(part)));
  for (const trigger of triggers) await env.DB.prepare(trigger.trim()).run();
}

describe("stage 5 on workerd with real D1", () => {
  const projectId = "p-s5-workerd";
  const keyId = "key-s5-admin";
  const runId = "arun-s5-workerd";
  const policyHash = "b".repeat(64);
  const ledger = serializeCostLedger(buildCostLedger({ primaryMicrousd: 100 }));
  const store = new D1AdaptiveStore(env.DB, 2, 10);

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await env.DB.batch(migrations.flatMap(statements).map((sql) => env.DB.prepare(sql)));
    await applyMigrationWithTriggers(__ADAPTIVE_POOL_OBSERVATIONS_SQL__);
    await applyMigrationWithTriggers(__ADAPTIVE_POOL_SERVING_SQL__);
    await env.DB.batch(statements(__ADAPTIVE_POOL_ROLLOUT_SQL__).map((sql) => env.DB.prepare(sql)));
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO projects
          (id, name, environment, status, default_mode, allowed_models, daily_request_limit, created_at)
         VALUES (?1, ?1, 'dev', 'active', 'static:baseline', ?2, 0, 1)`,
      ).bind(projectId, JSON.stringify(["glm-5.3", "glm-5.3-flash"])),
      env.DB.prepare(
        `INSERT INTO api_keys
          (id, prefix, key_salt, key_hash, project_id, role, status, created_at)
         VALUES (?1, 's5prefix', 'salt', 'hash', ?2, 'admin', 'active', 1)`,
      ).bind(keyId, projectId),
      env.DB.prepare(
        `INSERT INTO policies
          (id, project_id, version, status, document, doc_hash, created_at, accepted_at)
         VALUES ('pol-s5', ?1, 'v2', 'accepted', ?2, ?3, 1, 1)`,
      ).bind(projectId, JSON.stringify({ schema: 1 }), policyHash),
    ]);
    await store.updateConfig(
      projectId,
      {
        enabled: 1,
        minTrainSamples: 20,
        minHoldoutSamples: 20,
        qualityMargin: 0.1,
        maxUncertainty: 0.5,
        holdoutBps: 1_000,
        explorationBps: 200,
        driftMinSamples: 20,
        driftMaxQualityDrop: 0.05,
        driftMaxErrorDelta: 0.05,
        requiredCostReductionBps: 2_000,
        retentionDays: 30,
        updatedByKeyId: keyId,
        updatedAt: 10,
      },
      {
        id: "audit-config-s5",
        projectId,
        actorKeyId: keyId,
        actorPseudonym: "operator",
        action: "adaptive_config_updated",
        targetType: "adaptive_config",
        targetId: projectId,
        beforeHash: null,
        afterHash: policyHash,
        reason: "enable adaptive test config",
        createdAt: 10,
      },
    );
  });

  it("enforces the >=20% configured cost floor", async () => {
    const result = await env.DB.prepare(
      `UPDATE adaptive_config SET required_cost_reduction_bps = 1999 WHERE project_id = ?1`,
    ).bind(projectId).run().catch((error: Error) => error);
    expect(result).toBeInstanceOf(Error);
  });

  it("keeps named-pool promotion authority separate from all-pool authority", async () => {
    const promotion = {
      id: "promo-glm-s5",
      projectId,
      alias: "glm-5.3-flash",
      evidenceSource: "stage4_experiment",
      evidenceId: "exp-glm-s5",
      evidenceHash: policyHash,
      evidenceSampleCount: 8,
      acceptedByKeyId: keyId,
      acceptedPseudonym: "operator",
      acceptReason: "pool-specific experiment",
      acceptedAt: 31,
    };
    const acceptedAudit = {
      id: "audit-promo-glm-s5",
      projectId,
      actorKeyId: keyId,
      actorPseudonym: "operator",
      action: "model_promotion_accepted" as const,
      targetType: "model_promotion" as const,
      targetId: "glm:glm-5.3-flash",
      beforeHash: null,
      afterHash: policyHash,
      reason: "pool-specific experiment",
      createdAt: 31,
    };
    expect(await store.acceptPoolPromotion("glm", promotion, acceptedAudit)).toBe(true);
    expect(await store.acceptPoolPromotion("glm", { ...promotion, id: "promo-duplicate-s5" }, { ...acceptedAudit, id: "audit-duplicate-s5" })).toBe(false);
    expect(await store.acceptedAliases(projectId, [promotion.alias])).toEqual(new Set());
    expect(await store.acceptedPoolAliases(projectId, "glm", [promotion.alias])).toEqual(new Set([promotion.alias]));
    expect(await store.acceptedPoolAliases(projectId, "openai", [promotion.alias])).toEqual(new Set());
    expect((await store.listPoolPromotions(projectId, "glm", 10, 0))[0]?.state).toBe("accepted");
    const retireAudit = { ...acceptedAudit, id: "audit-retire-glm-s5", action: "model_promotion_retired" as const, reason: "retire candidate", createdAt: 32 };
    expect(await store.retirePoolPromotion(projectId, "glm", promotion.alias, { keyId, pseudonym: "operator" }, "retire candidate", retireAudit, 32)).toBe(true);
    expect(await store.acceptedPoolAliases(projectId, "glm", [promotion.alias])).toEqual(new Set());
    expect(await store.acceptPoolPromotion("glm", { ...promotion, id: "promo-reactivate-s5", acceptedAt: 33 }, { ...acceptedAudit, id: "audit-reactivate-s5", createdAt: 33 })).toBe(true);
    const audit = await env.DB.prepare(
      `SELECT action, target_id FROM adaptive_audit_events WHERE target_id = ?1 ORDER BY created_at`,
    ).bind(acceptedAudit.targetId).all<{ action: string; target_id: string }>();
    expect(audit.results.map((row) => row.action)).toEqual(["model_promotion_accepted", "model_promotion_retired", "model_promotion_accepted"]);
  });

  it("accepts only completed same-pool treatment observations as named promotion evidence", async () => {
    const experimentId = "exp-s5-glm-evidence";
    await env.DB.prepare(
      `INSERT INTO experiments
         (id, project_id, name, state, scope, treatment_policy_version,
          treatment_policy_hash, allocation_bps, guardrails, created_at,
          started_at, stopped_at, updated_at, pool)
       VALUES (?1, ?2, 'GLM evidence', 'completed', 'request', 'v2', ?3,
               5000, '{}', 1, 2, 3, 3, 'glm')`,
    ).bind(experimentId, projectId, policyHash).run();
    await env.DB.prepare(
      `INSERT INTO experiment_observations
         (experiment_id, request_id, project_id, cohort, policy_version,
          model_alias, task_class, success, duration_ms, estimated_microusd,
          created_at, pool)
       VALUES (?1, 'req-glm-evidence', ?2, 'treatment', 'v2',
               'glm-5.3-flash', 'classification', 1, 100, 100, 100000, 'glm')`,
    ).bind(experimentId, projectId).run();
    expect((await validateStage4Evidence(store, projectId, "glm-5.3-flash", experimentId, "glm")).ok).toBe(true);
    expect((await validateStage4Evidence(store, projectId, "glm-5.3-flash", experimentId, "all")).ok).toBe(false);
    expect((await validateStage4Evidence(store, projectId, "glm-5.3", experimentId, "glm")).ok).toBe(false);
  });

  it("guards activation when no eligible audited run exists", async () => {
    const activated = await store.activateDeployment(
      {
        id: "dep-invalid",
        projectId,
        runId: "arun-missing",
        sourcePolicyVersion: "v2",
        sourcePolicyHash: policyHash,
        previousPolicyVersion: "v2",
        previousPolicyHash: policyHash,
        activatedByKeyId: keyId,
        activatedPseudonym: "operator",
        activationReason: "must not activate",
        activatedAt: 20,
        updatedAt: 20,
      },
      {
        id: "audit-invalid-activation",
        projectId,
        actorKeyId: keyId,
        actorPseudonym: "operator",
        action: "adaptive_activated",
        targetType: "adaptive_deployment",
        targetId: "arun-missing",
        beforeHash: null,
        afterHash: null,
        reason: "must not activate",
        createdAt: 20,
      },
    );
    expect(activated).toBe(false);
    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_deployments WHERE project_id = ?1`,
    ).bind(projectId).first<{ n: number }>();
    expect(Number(count?.n ?? 0)).toBe(0);
  });

  it("rejects a named-pool run at the legacy project-wide deployment head", async () => {
    const namedRunId = "arun-s5-named-blocked";
    expect(await store.claimRun({
      id: namedRunId,
      projectId,
      pool: "glm",
      source: "admin",
      sourcePolicyVersion: "v2",
      sourcePolicyHash: policyHash,
      configSnapshotText: JSON.stringify({ schema: 1 }),
      configHash: policyHash,
      trainWindowStart: 100,
      trainWindowEnd: 200,
      holdoutWindowStart: 100,
      holdoutWindowEnd: 200,
      createdAt: 200,
    }, {
      id: "audit-named-run-created-s5",
      projectId,
      actorKeyId: null,
      actorPseudonym: "system",
      action: "adaptive_run_created",
      targetType: "adaptive_run",
      targetId: namedRunId,
      beforeHash: null,
      afterHash: policyHash,
      reason: "claim named run for isolation test",
      createdAt: 200,
    })).toBe(true);
    expect(await store.claimRun({
      id: namedRunId,
      projectId,
      pool: "all",
      source: "admin",
      sourcePolicyVersion: "v2",
      sourcePolicyHash: policyHash,
      configSnapshotText: JSON.stringify({ schema: 1 }),
      configHash: policyHash,
      trainWindowStart: 100,
      trainWindowEnd: 200,
      holdoutWindowStart: 100,
      holdoutWindowEnd: 200,
      createdAt: 200,
    }, {
      id: "audit-cross-pool-claim-denied",
      projectId,
      actorKeyId: null,
      actorPseudonym: "system",
      action: "adaptive_run_created",
      targetType: "adaptive_run",
      targetId: namedRunId,
      beforeHash: null,
      afterHash: policyHash,
      reason: "cross-pool claim denied",
      createdAt: 200,
    })).toBe(false);
    const crossPoolAudit = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_audit_events WHERE id = 'audit-cross-pool-claim-denied'`,
    ).first<{ n: number }>();
    expect(crossPoolAudit?.n).toBe(0);
    await env.DB.prepare(
      `UPDATE adaptive_runs SET state = 'eligible', decision = 'eligible', finished_at = 210
       WHERE id = ?1`,
    ).bind(namedRunId).run();
    expect((await store.findRun(projectId, namedRunId))?.pool).toBe("glm");
    const activated = await store.activateDeployment({
      id: "dep-named-denied",
      projectId,
      runId: namedRunId,
      sourcePolicyVersion: "v2",
      sourcePolicyHash: policyHash,
      previousPolicyVersion: "v2",
      previousPolicyHash: policyHash,
      activatedByKeyId: keyId,
      activatedPseudonym: "operator",
      activationReason: "must deny named pool",
      activatedAt: 220,
      updatedAt: 220,
    }, {
      id: "audit-named-activation-denied",
      projectId,
      actorKeyId: keyId,
      actorPseudonym: "operator",
      action: "adaptive_activated",
      targetType: "adaptive_deployment",
      targetId: namedRunId,
      beforeHash: null,
      afterHash: null,
      reason: "must deny named pool",
      createdAt: 220,
    });
    expect(activated).toBe(false);
    expect(await store.findActiveDeployment(projectId)).toBeNull();
    const audit = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_audit_events WHERE id = 'audit-named-activation-denied'`,
    ).first<{ n: number }>();
    expect(audit?.n).toBe(0);
  });

  it("stages, isolates, and reverts a named-pool head without serving authority", async () => {
    const runId = "arun-s5-glm-head";
    const alias = "glm-5.3";
    const promotion = {
      id: "promo-glm-head-s5", projectId, alias,
      evidenceSource: "stage4_experiment", evidenceId: "exp-glm-head-s5",
      evidenceHash: policyHash, evidenceSampleCount: 20,
      acceptedByKeyId: keyId, acceptedPseudonym: "operator",
      acceptReason: "pool head test", acceptedAt: 301,
    };
    expect(await store.acceptPoolPromotion("glm", promotion, {
      id: "audit-glm-head-promo-s5", projectId, actorKeyId: keyId,
      actorPseudonym: "operator", action: "model_promotion_accepted",
      targetType: "model_promotion", targetId: `glm:${alias}`,
      beforeHash: null, afterHash: policyHash, reason: "pool head test", createdAt: 301,
    })).toBe(true);
    expect(await store.claimRun({
      id: runId, projectId, pool: "glm", source: "admin",
      sourcePolicyVersion: "v2", sourcePolicyHash: policyHash,
      configSnapshotText: JSON.stringify({ schema: 1 }), configHash: policyHash,
      trainWindowStart: 1, trainWindowEnd: 200,
      holdoutWindowStart: 201, holdoutWindowEnd: 300, createdAt: 302,
    }, {
      id: "audit-glm-head-run-s5", projectId, actorKeyId: keyId,
      actorPseudonym: "operator", action: "adaptive_run_created",
      targetType: "adaptive_run", targetId: runId,
      beforeHash: null, afterHash: policyHash, reason: "pool head test", createdAt: 302,
    })).toBe(true);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE adaptive_runs SET state = 'eligible', decision = 'eligible',
           cost_reduction_bps = 2500, static_holdout_n = 25, learned_holdout_n = 25,
           static_quality_lcb = 0.8, learned_quality_lcb = 0.8,
           finished_at = 303, updated_at = 303 WHERE id = ?1`,
      ).bind(runId),
      env.DB.prepare(
        `INSERT INTO adaptive_segment_routes
           (run_id, segment_key, selected_alias, safe_alias, samples_train,
            uncertainty, total_cost_microusd, confident, created_at)
         VALUES (?1, 'segment-glm-head-s5', ?2, 'static:baseline',
                 100, 0.1, 1000, 1, 303)`,
      ).bind(runId, alias),
    ]);
    const head = {
      id: "dep-glm-head-s5", projectId, pool: "glm" as const, runId,
      sourcePolicyVersion: "v2", sourcePolicyHash: policyHash,
      previousPolicyVersion: "v2", previousPolicyHash: policyHash,
      stagedByKeyId: keyId, stagedPseudonym: "operator",
      stageReason: "verify named head", stagedAt: 304, updatedAt: 304,
    };
    expect(await store.stagePoolDeployment({ ...head, sourcePolicyHash: "0".repeat(64) }, "audit-stale-glm-head-s5")).toBe(false);
    expect(await store.stagePoolDeployment({ ...head, previousPolicyHash: "0".repeat(64) }, "audit-wrong-previous-glm-s5")).toBe(false);
    await env.DB.prepare(
      `INSERT INTO adaptive_segment_routes
         (run_id, segment_key, selected_alias, safe_alias, samples_train,
          uncertainty, total_cost_microusd, confident, created_at)
       VALUES (?1, 'segment-unpromoted-s5', 'gpt-6-luna', 'static:baseline',
               100, 0.1, 1000, 1, 303)`,
    ).bind(runId).run();
    expect(await store.stagePoolDeployment(head, "audit-unpromoted-glm-head-s5")).toBe(false);
    await env.DB.prepare(
      `DELETE FROM adaptive_segment_routes WHERE run_id = ?1 AND segment_key = ?2`,
    ).bind(runId, "segment-unpromoted-s5").run();
    expect(await store.stagePoolDeployment({ ...head, pool: "openai" }, "audit-wrong-pool-head-s5")).toBe(false);
    expect(await store.stagePoolDeployment(head, "audit-stage-glm-head-s5")).toBe(true);
    expect(await store.stagePoolDeployment({ ...head, id: "dep-duplicate-glm-s5" }, "audit-duplicate-glm-head-s5")).toBe(false);
    expect((await store.findPoolDeploymentHead(projectId, "glm"))?.state).toBe("staged");
    expect(await store.findPoolDeploymentHead(projectId, "openai")).toBeNull();
    expect(await store.findDeploymentHead(projectId)).toBeNull();
    expect(await store.findActiveDeployment(projectId)).toBeNull();
    const namedObservation = (requestId: string, pool: string, observedRunId: string, observedProjectId = projectId) =>
      env.DB.prepare(
        `INSERT INTO adaptive_pool_observations
           (project_id, request_id, pool, run_id, deployment_id, segment_key,
            cohort, policy_version, model_alias, task_class, success,
            duration_ms, total_microusd, cost_components, adaptive_split_key, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'segment-glm-head-s5',
                 'learned', 'v2', 'glm-5.3', 'classification', 1,
                 100, 70, ?6, 'server-owned', 304)`,
      ).bind(observedProjectId, requestId, pool, observedRunId, head.id, ledger);
    await expect(namedObservation("req-staged-denied", "glm", runId).run()).rejects.toThrow();
    await expect(namedObservation("req-cross-pool-denied", "openai", runId).run()).rejects.toThrow();
    await expect(namedObservation("req-cross-run-denied", "glm", "arun-s5-named-blocked").run()).rejects.toThrow();
    await expect(namedObservation("req-cross-project-denied", "glm", runId, "unknown-project").run()).rejects.toThrow();
    const namedCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_pool_observations WHERE project_id = ?1`,
    ).bind(projectId).first<{ n: number }>();
    expect(namedCount?.n).toBe(0);
    expect(await store.revertPoolDeployment(projectId, "glm", { keyId, pseudonym: "operator" }, "revert stage", "audit-revert-glm-head-s5", 305)).toBe(true);
    expect(await store.revertPoolDeployment(projectId, "glm", { keyId, pseudonym: "operator" }, "duplicate revert", "audit-duplicate-revert-glm-s5", 306)).toBe(false);
    expect((await store.findPoolDeploymentHead(projectId, "glm"))?.state).toBe("reverted");
    const audit = await env.DB.prepare(
      `SELECT action FROM adaptive_pool_deployment_audit WHERE project_id = ?1 AND pool = 'glm' ORDER BY created_at`,
    ).bind(projectId).all<{ action: string }>();
    expect(audit.results.map((row) => row.action)).toEqual(["staged", "reverted"]);
    const rejectedAudit = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_pool_deployment_audit WHERE id IN
         ('audit-stale-glm-head-s5', 'audit-wrong-previous-glm-s5',
          'audit-unpromoted-glm-head-s5', 'audit-wrong-pool-head-s5', 'audit-duplicate-glm-head-s5')`,
    ).first<{ n: number }>();
    expect(rejectedAudit?.n).toBe(0);
    const generated = await generateProjectKey();
    await env.DB.prepare(
      `INSERT INTO api_keys
         (id, prefix, key_salt, key_hash, project_id, role, status, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'admin', 'active', 307)`,
    ).bind(`key-${generated.prefix}`, generated.prefix, generated.salt, generated.hash, projectId).run();
    const request = async (path: string, method: string, body?: Record<string, unknown>) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request(`https://router.test/v1/admin/adaptive${path}`, {
        method,
        headers: { authorization: `Bearer ${generated.full}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }), env, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    };
    const invalidRun = await request("/runs", "POST", {
      pool: "unknown", reason: "pool validation must fail",
    });
    expect(invalidRun.status).toBe(400);
    const namedRun = await request("/runs", "POST", {
      pool: "glm", reason: "review an offline named-pool candidate",
    });
    expect(namedRun.status).toBe(202);
    expect(await namedRun.json()).toMatchObject({ ok: true, pool: "glm" });
    const denied = await request("/pool-deployments/stage", "POST", {
      pool: "openai", run_id: runId, reason: "cross-pool must fail",
    });
    expect(denied.status).toBe(403);
    const staged = await request("/pool-deployments/stage", "POST", {
      pool: "glm", run_id: runId, reason: "re-stage after review",
    });
    expect(staged.status).toBe(201);
    expect(await staged.json()).toMatchObject({ state: "staged", serving: false });
    const status = await request("/pool-deployments?pool=glm", "GET");
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ deployment: { pool: "glm", runId, state: "staged" } });
    const reverted = await request("/pool-deployments/revert", "POST", {
      pool: "glm", reason: "stop staged candidate",
    });
    expect(reverted.status).toBe(200);
    expect(await reverted.json()).toMatchObject({ state: "reverted", serving: false });
  });

  it("records reversible named activation epochs without changing the all-only runtime", async () => {
    const runId = "arun-s5-glm-head";
    const stagedAt = Date.now() + 1_000;
    const stage = {
      id: "dep-glm-epoch-1", projectId, pool: "glm" as const, runId,
      sourcePolicyVersion: "v2", sourcePolicyHash: policyHash,
      previousPolicyVersion: "v2", previousPolicyHash: policyHash,
      stagedByKeyId: keyId, stagedPseudonym: "operator",
      stageReason: "prepare named epoch", stagedAt, updatedAt: stagedAt,
    };
    expect(await store.stagePoolDeployment(stage, "audit-glm-epoch-stage-1")).toBe(true);
    const head = await store.findPoolDeploymentHead(projectId, "glm");
    expect(head).toMatchObject({ pool: "glm", runId, state: "staged", stagedAt });
    const activation = {
      id: "serving-glm-epoch-1", projectId, pool: "glm" as const,
      deploymentId: head!.id, runId, actorKeyId: keyId,
      actorPseudonym: "operator", reason: "reviewed candidate", nowMs: stagedAt + 1,
    };
    const features = extractFeatures({
      request: { model: "auto:balance", messages: [{ role: "user", content: "classify" }], router: { task: "classification" } },
      policy: DEFAULT_POLICY, routerTotalTimeoutMs: 10_000,
    });
    const exactSegment = segmentKey(segmentComponents(features, "balance"));
    await env.DB.prepare(
      `INSERT INTO adaptive_segment_routes
         (run_id, segment_key, selected_alias, safe_alias, samples_train,
          uncertainty, total_cost_microusd, confident, created_at)
       VALUES (?1, ?2, 'glm-5.3', 'static:baseline', 100, 0.1, 1000, 1, ?3)`,
    ).bind(runId, exactSegment, stagedAt).run();
    expect(await store.activatePoolServing({ ...activation, pool: "openai" }, "audit-glm-epoch-wrong-pool")).toBe(false);
    expect(await store.activatePoolServing({ ...activation, runId: "arun-s5-named-blocked" }, "audit-glm-epoch-wrong-run")).toBe(false);
    await env.DB.prepare(`UPDATE adaptive_config SET enabled = 0 WHERE project_id = ?1`).bind(projectId).run();
    expect(await store.activatePoolServing(activation, "audit-glm-epoch-disabled")).toBe(false);
    await env.DB.prepare(`UPDATE adaptive_config SET enabled = 1 WHERE project_id = ?1`).bind(projectId).run();
    await env.DB.prepare(
      `UPDATE model_pool_promotions SET state = 'retired', retired_at = ?2,
         retired_pseudonym = 'operator', retire_reason = 'test activation recheck'
       WHERE project_id = ?1 AND pool = 'glm' AND alias = 'glm-5.3'`,
    ).bind(projectId, stagedAt).run();
    expect(await store.activatePoolServing(activation, "audit-glm-epoch-retired-promotion")).toBe(false);
    await env.DB.prepare(
      `UPDATE model_pool_promotions SET state = 'accepted', retired_at = NULL,
         retired_pseudonym = NULL, retire_reason = NULL
       WHERE project_id = ?1 AND pool = 'glm' AND alias = 'glm-5.3'`,
    ).bind(projectId).run();
    expect(await store.activatePoolServing(activation, "audit-glm-epoch-active-1")).toBe(true);
    expect(await store.poolCanaryBps(projectId, "glm")).toBe(0);
    const overlayInput = {
      store, derivationKey: "server-key", projectId, pool: "glm" as const,
      policyVersion: "v2", policyHash, policyAuthoritative: true,
      features, mode: "balance" as const, liveLearningAllowed: true,
    };
    expect(await resolveAdaptiveOverlay({ ...overlayInput, nonce: "before-canary" }))
      .toEqual({ active: false });
    expect(await store.setPoolCanaryBps(projectId, "glm", 501,
      { keyId, pseudonym: "operator" }, "above cap", "audit-canary-invalid-s5", stagedAt + 1)).toBe(false);
    const operator = await generateProjectKey();
    await env.DB.prepare(
      `INSERT INTO api_keys
         (id, prefix, key_salt, key_hash, project_id, role, status, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'admin', 'active', ?6)`,
    ).bind(`key-${operator.prefix}`, operator.prefix, operator.salt, operator.hash, projectId, stagedAt).run();
    const servingRequest = async (path: string, method: string, body?: Record<string, unknown>) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request(`https://router.test/v1/admin/adaptive${path}`, {
        method, headers: { authorization: `Bearer ${operator.full}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }), env, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    };
    const beforeCanary = await servingRequest("/pool-serving?pool=glm", "GET");
    expect(beforeCanary.status).toBe(200);
    expect(await beforeCanary.json()).toMatchObject({ pool: "glm", canaryBps: 0, effectiveServing: false });
    expect((await servingRequest("/pool-serving/canary", "POST", {
      pool: "glm", canary_bps: 501, reason: "must reject above cap",
    })).status).toBe(400);
    const canaryEnabled = await servingRequest("/pool-serving/canary", "POST", {
      pool: "glm", canary_bps: 500, reason: "start limited canary",
    });
    expect(canaryEnabled.status).toBe(200);
    expect(await canaryEnabled.json()).toMatchObject({ pool: "glm", canaryBps: 500 });
    await env.DB.prepare(`UPDATE adaptive_config SET enabled = 0 WHERE project_id = ?1`).bind(projectId).run();
    const pausedStatus = await servingRequest("/pool-serving?pool=glm", "GET");
    expect(await pausedStatus.json()).toMatchObject({ canaryBps: 500, effectiveServing: false });
    await env.DB.prepare(`UPDATE adaptive_config SET enabled = 1 WHERE project_id = ?1`).bind(projectId).run();
    let canaryNonce: string | null = null;
    for (let index = 0; index < 500 && canaryNonce === null; index += 1) {
      const nonce = `server-${index}`;
      const canary = await poolCanaryBucket({
        derivationKey: "server-key", projectId, pool: "glm", runId, nonce,
      });
      const holdout = await holdoutBucket({
        derivationKey: "server-key", projectId, pool: "glm", runId, nonce,
      });
      if (canary < 500 && holdout >= 1_000) canaryNonce = nonce;
    }
    expect(canaryNonce).not.toBeNull();
    const learned = await resolveAdaptiveOverlay({ ...overlayInput, nonce: canaryNonce! });
    expect(learned).toMatchObject({ active: true, cohort: "learned", alias: "glm-5.3" });
    expect(learned.active && learned.deployment.id).toBe(activation.id);
    expect(await resolveAdaptiveOverlay({ ...overlayInput, nonce: canaryNonce!, policyHash: "0".repeat(64) }))
      .toEqual({ active: false });
    expect(await resolveAdaptiveOverlay({ ...overlayInput, nonce: canaryNonce!, policyAuthoritative: false }))
      .toEqual({ active: false });
    expect(await resolveAdaptiveOverlay({ ...overlayInput, pool: "openai", nonce: "server-1" }))
      .toEqual({ active: false });
    expect(await store.activatePoolServing({ ...activation, id: "serving-glm-duplicate" }, "audit-glm-epoch-duplicate")).toBe(false);
    const rejectedActivationAudits = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_pool_serving_audit WHERE id IN
       ('audit-glm-epoch-wrong-pool', 'audit-glm-epoch-wrong-run',
        'audit-glm-epoch-disabled', 'audit-glm-epoch-retired-promotion',
        'audit-glm-epoch-duplicate')`,
    ).first<{ n: number }>();
    expect(rejectedActivationAudits?.n).toBe(0);
    expect(await store.findActiveDeployment(projectId)).toBeNull();
    await expect(env.DB.prepare(
      `UPDATE adaptive_pool_deployments SET state = 'reverted' WHERE id = ?1`,
    ).bind(head!.id).run()).rejects.toThrow();
    await expect(env.DB.prepare(
      `UPDATE adaptive_pool_deployments SET pool = 'openai' WHERE id = ?1`,
    ).bind(head!.id).run()).rejects.toThrow();
    await expect(env.DB.prepare(
      `UPDATE adaptive_pool_serving_deployments SET pool = 'openai' WHERE id = ?1`,
    ).bind(activation.id).run()).rejects.toThrow();
    await expect(env.DB.prepare(
      `INSERT INTO adaptive_pool_serving_deployments
         (id, project_id, pool, run_id, deployment_id, staged_at, state,
          activated_pseudonym, activation_reason, activated_at, updated_at)
       VALUES ('serving-glm-forged', ?1, 'openai', ?2, ?3, ?4, 'active',
               'operator', 'forged identity', ?5, ?5)`,
    ).bind(projectId, runId, head!.id, stagedAt, stagedAt + 1).run()).rejects.toThrow();
    expect(await store.revertPoolDeployment(projectId, "glm", { keyId, pseudonym: "operator" },
      "head cannot revert first", "audit-glm-epoch-head-blocked", stagedAt + 2)).toBe(false);
    const blockedHeadAudit = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_pool_deployment_audit WHERE id = 'audit-glm-epoch-head-blocked'`,
    ).first<{ n: number }>();
    expect(blockedHeadAudit?.n).toBe(0);

    const observe = (requestId: string, pool: string, run: string, servingId: string) => env.DB.prepare(
      `INSERT INTO adaptive_pool_observations
         (project_id, request_id, pool, run_id, deployment_id, serving_deployment_id,
          segment_key, cohort, policy_version, model_alias, task_class, success,
          duration_ms, total_microusd, cost_components, adaptive_split_key, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'segment-glm-head-s5',
               'learned', 'v2', 'glm-5.3', 'classification', 1,
               100, 70, ?7, 'server-owned', ?8)`,
    ).bind(projectId, requestId, pool, run, head!.id, servingId, ledger, stagedAt + 2);
    await expect(observe("req-epoch-wrong-pool", "openai", runId, activation.id).run()).rejects.toThrow();
    await expect(observe("req-epoch-wrong-run", "glm", "arun-s5-named-blocked", activation.id).run()).rejects.toThrow();
    await expect(observe("req-epoch-wrong-serving", "glm", runId, "missing-serving").run()).rejects.toThrow();
    await observe("req-epoch-valid", "glm", runId, activation.id).run();
    await store.insertPoolObservation({
      projectId, pool: "glm", requestId: "req-epoch-writer", runId,
      deploymentId: head!.id, servingDeploymentId: activation.id,
      segmentKey: "segment-glm-head-s5", cohort: "holdout", policyVersion: "v2",
      modelAlias: "glm-5.3", taskClass: "classification", success: true,
      errorCode: null, durationMs: 110, totalMicrousd: 70,
      costComponentsText: ledger, createdAt: stagedAt + 2,
    });
    expect(await store.observationForRequest(projectId, "req-epoch-writer"))
      .toEqual({ runId, pool: "glm", cohort: "holdout" });
    expect(await store.insertOutcome({
      id: "outcome-glm-epoch", projectId, pool: "glm", requestId: "req-epoch-writer",
      runId, cohort: "holdout", signalType: "rating", reward: 1,
      validatorVersion: "test-v1", idempotencyKey: null, createdAt: stagedAt + 3,
    })).toBe(true);
    expect(await store.outcomeForReplay(projectId, "req-epoch-writer", "rating"))
      .toMatchObject({ runId, pool: "glm", reward: 1 });
    expect(await store.loadAdaptiveEvidence("server-key", projectId, 1_000, stagedAt + 1, stagedAt + 4, "glm"))
      .toEqual(expect.arrayContaining([expect.objectContaining({ requestId: "req-epoch-writer", reward: 1 })]));
    expect(await store.loadAdaptiveEvidence("server-key", projectId, 1_000, stagedAt + 1, stagedAt + 4, "all"))
      .toEqual([]);
    expect(await store.driftArmStats(activation.id, stagedAt + 1, ["holdout"], "glm"))
      .toMatchObject({ n: 1, successes: 1, p95DurationMs: 110 });
    expect(await store.driftArmStats(activation.id, stagedAt + 1, ["holdout"], "all"))
      .toMatchObject({ n: 0, successes: 0 });
    expect(await store.listActivePoolServingPage(10))
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: activation.id, pool: "glm" })]));
    await expect(env.DB.prepare(
      `UPDATE adaptive_pool_observations SET pool = 'openai' WHERE project_id = ?1 AND request_id = 'req-epoch-valid'`,
    ).bind(projectId).run()).rejects.toThrow();
    expect(await store.revertPoolServing(projectId, "openai", { keyId, pseudonym: "operator" },
      "wrong pool", "audit-glm-epoch-wrong-revert", stagedAt + 3)).toBe(false);
    for (let index = 0; index < 20; index += 1) {
      const shared = {
        projectId, pool: "glm" as const, runId, deploymentId: head!.id,
        servingDeploymentId: activation.id, segmentKey: "segment-glm-head-s5",
        policyVersion: "v2", modelAlias: "glm-5.3", taskClass: "classification",
        errorCode: null, durationMs: 100, totalMicrousd: 70,
        costComponentsText: ledger, createdAt: stagedAt + 3,
      };
      await store.insertPoolObservation({ ...shared, requestId: `req-drift-static-${index}`, cohort: "holdout", success: true });
      await store.insertPoolObservation({ ...shared, requestId: `req-drift-learned-${index}`, cohort: "learned", success: false });
    }
    const autoRevert = await evaluateDeploymentDrift(store, {
      id: activation.id, projectId, activatedAt: stagedAt + 1, pool: "glm",
    }, stagedAt + 4);
    expect(autoRevert).toMatchObject({ pool: "glm", decision: "revert", reverted: true });
    expect(autoRevert.breaches).toContain("error_regression");
    expect(await store.poolCanaryBps(projectId, "glm")).toBe(0);
    expect(await store.findActivePoolServing(projectId, "glm")).toBeNull();
    expect(await store.observationForRequest(projectId, "req-epoch-writer"))
      .toEqual({ runId, pool: "glm", cohort: "holdout" });
    await expect(env.DB.prepare(
      `UPDATE adaptive_pool_serving_deployments SET state = 'active',
         reverted_at = NULL, reverted_pseudonym = NULL, revert_reason = NULL
       WHERE id = ?1`,
    ).bind(activation.id).run()).rejects.toThrow();
    await expect(observe("req-epoch-after-revert", "glm", runId, activation.id).run()).rejects.toThrow();
    expect(await store.activatePoolServing({ ...activation, id: "serving-glm-replay" }, "audit-glm-epoch-replay")).toBe(false);
    expect(await store.revertPoolDeployment(projectId, "glm", { keyId, pseudonym: "operator" },
      "return head to staged pool", "audit-glm-epoch-head-reverted", stagedAt + 4)).toBe(true);

    const stagedAt2 = stagedAt + 10;
    expect(await store.stagePoolDeployment({ ...stage, id: "dep-glm-epoch-2", stagedAt: stagedAt2, updatedAt: stagedAt2 },
      "audit-glm-epoch-stage-2")).toBe(true);
    const head2 = await store.findPoolDeploymentHead(projectId, "glm");
    expect(head2?.id).toBe(head?.id);
    expect(await store.activatePoolServing({ ...activation, id: "serving-glm-epoch-2", nowMs: stagedAt2 + 1 },
      "audit-glm-epoch-active-2")).toBe(true);
    const history = await env.DB.prepare(
      `SELECT id, state, staged_at FROM adaptive_pool_serving_deployments
       WHERE project_id = ?1 AND pool = 'glm' ORDER BY staged_at`,
    ).bind(projectId).all<{ id: string; state: string; staged_at: number }>();
    expect(history.results.map((row) => [row.id, row.state, row.staged_at])).toEqual([
      [activation.id, "reverted", stagedAt], ["serving-glm-epoch-2", "active", stagedAt2],
    ]);
    const original = await env.DB.prepare(
      `SELECT run_id, pool, serving_deployment_id FROM adaptive_pool_observations
       WHERE project_id = ?1 AND request_id = 'req-epoch-valid'`,
    ).bind(projectId).first<{ run_id: string; pool: string; serving_deployment_id: string }>();
    expect(original).toMatchObject({ run_id: runId, pool: "glm", serving_deployment_id: activation.id });
    const operatorRevert = await servingRequest("/pool-serving/revert", "POST", {
      pool: "glm", reason: "complete lifecycle test",
    });
    expect(operatorRevert.status).toBe(200);
    expect(await operatorRevert.json()).toMatchObject({ pool: "glm", state: "reverted", canaryBps: 0 });
    expect(await store.revertPoolDeployment(projectId, "glm", { keyId, pseudonym: "operator" },
      "complete lifecycle test", "audit-glm-epoch-head-final", stagedAt2 + 3)).toBe(true);
    const stagedAt3 = stagedAt2 + 10;
    expect(await store.stagePoolDeployment({
      ...stage, id: "dep-glm-epoch-3", stagedAt: stagedAt3, updatedAt: stagedAt3,
    }, "audit-glm-epoch-stage-3")).toBe(true);
    const operatorActivation = await servingRequest("/pool-serving/activate", "POST", {
      pool: "glm", reason: "operator-approved new epoch",
    });
    expect(operatorActivation.status).toBe(201);
    expect(await operatorActivation.json()).toMatchObject({ pool: "glm", canaryBps: 0 });
    const operatorFinalRevert = await servingRequest("/pool-serving/revert", "POST", {
      pool: "glm", reason: "operator stop before traffic",
    });
    expect(operatorFinalRevert.status).toBe(200);
    expect(await store.findActivePoolServing(projectId, "glm")).toBeNull();
    expect(await store.revertPoolDeployment(projectId, "glm", { keyId, pseudonym: "operator" },
      "leave no staged head", "audit-glm-epoch-head-third", stagedAt3 + 1)).toBe(true);
  });

  it("claims/materializes/activates atomically and persists observations", async () => {
    expect(
      await store.claimRun(
        {
          id: runId,
          projectId,
          pool: "all",
          source: "admin",
          sourcePolicyVersion: "v2",
          sourcePolicyHash: policyHash,
          configSnapshotText: JSON.stringify({ schema: 1 }),
          configHash: policyHash,
          trainWindowStart: 100,
          trainWindowEnd: 200,
          holdoutWindowStart: 100,
          holdoutWindowEnd: 200,
          createdAt: 200,
        },
        {
          id: "audit-run-created-s5",
          projectId,
          actorKeyId: null,
          actorPseudonym: "system",
          action: "adaptive_run_created",
          targetType: "adaptive_run",
          targetId: runId,
          beforeHash: null,
          afterHash: policyHash,
          reason: "claim run",
          createdAt: 200,
        },
      ),
    ).toBe(true);
    const claimed = await store.findRun(projectId, runId);
    expect(claimed?.trainWindowStart).toBe(100);
    expect(claimed?.holdoutWindowEnd).toBe(200);

    const segmentKey = '["seg","v1","classification","low","text","no","no","0","0","balance"]';
    expect(
      await store.materializeRun(
        runId,
        {
          trainCount: 40,
          holdoutCount: 40,
          staticHoldoutN: 20,
          learnedHoldoutN: 20,
          staticQualityLcb: 0.9,
          learnedQualityLcb: 0.9,
          staticRewardMean: 1,
          learnedRewardMean: 1,
          staticErrorRate: 0,
          learnedErrorRate: 0,
          staticP95LatencyMs: 100,
          learnedP95LatencyMs: 90,
          staticCostPerSuccessMicrousd: 100,
          learnedCostPerSuccessMicrousd: 70,
          costReductionBps: 3_000,
          costComponentsText: ledger,
          segmentCount: 1,
          decision: "eligible",
          rejectionCode: null,
          draftHash: "c".repeat(64),
        },
        [{
          segmentKey,
          selectedAlias: "glm-5.3-flash",
          safeAlias: "static:baseline",
          explorationAlias: null,
          samplesTrain: 40,
          rewardMean: 1,
          rewardLcb: 0.9,
          uncertainty: 0.1,
          successRate: 1,
          errorRate: 0,
          p95LatencyMs: 90,
          costPerSuccessMicrousd: 70,
          totalCostMicrousd: 2_800,
          confident: true,
        }],
        {
          id: "audit-run-materialized-s5",
          projectId,
          actorKeyId: null,
          actorPseudonym: "system",
          action: "adaptive_run_materialized",
          targetType: "adaptive_run",
          targetId: runId,
          beforeHash: policyHash,
          afterHash: "c".repeat(64),
          reason: "materialize run",
          createdAt: 210,
        },
        210,
      ),
    ).toBe(true);

    expect(
      await store.activateDeployment(
        {
          id: "dep-s5",
          projectId,
          runId,
          sourcePolicyVersion: "v2",
          sourcePolicyHash: policyHash,
          previousPolicyVersion: "v2",
          previousPolicyHash: policyHash,
          activatedByKeyId: keyId,
          activatedPseudonym: "operator",
          activationReason: "activate eligible run",
          activatedAt: 220,
          updatedAt: 220,
        },
        {
          id: "audit-activate-s5",
          projectId,
          actorKeyId: keyId,
          actorPseudonym: "operator",
          action: "adaptive_activated",
          targetType: "adaptive_deployment",
          targetId: runId,
          beforeHash: policyHash,
          afterHash: "c".repeat(64),
          reason: "activate eligible run",
          createdAt: 220,
        },
      ),
    ).toBe(true);

    for (let index = 0; index < 3; index += 1) {
      await store.insertObservation({
        projectId,
        pool: "all",
        requestId: `req-${index}`,
        runId,
        deploymentId: "dep-s5",
        segmentKey,
        cohort: index === 0 ? "holdout" : "learned",
        policyVersion: "v2",
        modelAlias: index === 0 ? "glm-5.3" : "glm-5.3-flash",
        taskClass: "classification",
        success: true,
        errorCode: null,
        durationMs: 100 + index,
        totalMicrousd: 70,
        costComponentsText: ledger,
        createdAt: 300,
      });
    }
    const evidence = await store.loadAdaptiveEvidence("server-key", projectId, 1_000, 300, 301);
    expect(evidence.map((row) => row.requestId)).toEqual(["req-0", "req-1", "req-2"]);
    await env.DB.prepare("UPDATE adaptive_observations SET pool = 'glm' WHERE project_id = ?1 AND request_id = 'req-2'")
      .bind(projectId).run();
    expect(await store.observationForRequest(projectId, "req-2")).toBeNull();
    const feedbackRow = {
      id: "outcome-pool-s5", projectId, requestId: "req-0", runId,
      cohort: "holdout" as const, signalType: "rating", reward: 0.5,
      validatorVersion: "test-v1", idempotencyKey: null, createdAt: 302,
    };
    expect(await store.insertOutcome({ ...feedbackRow, pool: "glm" })).toBe(false);
    expect(await store.insertOutcome({ ...feedbackRow, pool: "all" })).toBe(true);
    expect(await store.outcomeForReplay(projectId, "req-0", "rating"))
      .toMatchObject({ pool: "all", runId, cohort: "holdout", reward: 0.5 });
    await env.DB.prepare(
      `INSERT INTO adaptive_outcomes
         (id, project_id, request_id, run_id, cohort, signal_type, reward, validator_version, created_at)
       VALUES ('outcome-legacy-default-s5', ?1, 'req-1', ?2, 'learned', 'thumbs', 1, 'test-v1', 302)`,
    ).bind(projectId, runId).run();
    expect(await store.outcomeForReplay(projectId, "req-1", "thumbs"))
      .toMatchObject({ pool: "all", runId, cohort: "learned" });
    expect(await store.insertOutcome({
      ...feedbackRow, id: "outcome-cross-run-s5", requestId: "req-2", cohort: "learned", pool: "glm",
    })).toBe(false);
    const isolated = await store.loadAdaptiveEvidence("server-key", projectId, 1_000, 300, 301);
    expect(isolated.map((row) => row.requestId)).toEqual(["req-0", "req-1"]);
    const namedEvidence = await store.loadAdaptiveEvidence("server-key", projectId, 1_000, 300, 301, "glm");
    expect(namedEvidence).toEqual([]);
    const offlineInput = {
      store, derivationKey: "server-key", projectId, runId: "arun-s5-offline-glm",
      source: "admin" as const, pool: "glm" as const, nowMs: 301,
    };
    const offlineClaim = await claimAdaptiveRun(offlineInput);
    expect(offlineClaim).toMatchObject({ status: "claimed", pool: "glm" });
    expect((await store.findRun(projectId, offlineInput.runId))?.pool).toBe("glm");
    const offlineEvidence = await loadEvidenceForRun(offlineInput, offlineClaim);
    expect(offlineEvidence.samples).toEqual([]);
    const learnedStats = await store.driftArmStats("dep-s5", 220, ["learned", "explore"]);
    expect(learnedStats).toMatchObject({ n: 1, successes: 1, p95DurationMs: 101 });
    expect(await store.driftArmStats("dep-s5", 220, ["learned", "explore"], "glm"))
      .toMatchObject({ n: 0, successes: 0, p95DurationMs: null });
  });

  it("isolates drift evidence after revert and re-activation", async () => {
    expect(
      await store.revertDeployment(
        projectId,
        { keyId, pseudonym: "operator" },
        "revert before replacement",
        {
          id: "audit-revert-before-replacement",
          projectId,
          actorKeyId: keyId,
          actorPseudonym: "operator",
          action: "adaptive_reverted",
          targetType: "adaptive_deployment",
          targetId: "dep-s5",
          beforeHash: null,
          afterHash: null,
          reason: "revert before replacement",
          createdAt: 400,
        },
        400,
      ),
    ).toBe(true);
    expect(
      await store.activateDeployment(
        {
          id: "dep-replacement",
          projectId,
          runId,
          sourcePolicyVersion: "v2",
          sourcePolicyHash: policyHash,
          previousPolicyVersion: "v2",
          previousPolicyHash: policyHash,
          activatedByKeyId: keyId,
          activatedPseudonym: "operator",
          activationReason: "replace after revert",
          activatedAt: 500,
          updatedAt: 500,
        },
        {
          id: "audit-activate-replacement",
          projectId,
          actorKeyId: keyId,
          actorPseudonym: "operator",
          action: "adaptive_activated",
          targetType: "adaptive_deployment",
          targetId: runId,
          beforeHash: policyHash,
          afterHash: "c".repeat(64),
          reason: "replace after revert",
          createdAt: 500,
        },
      ),
    ).toBe(true);
    const head = await store.findActiveDeployment(projectId);
    expect(head).toMatchObject({ id: "dep-s5", activatedAt: 500, state: "active" });
    expect(await store.driftArmStats("dep-s5", 500, ["learned", "explore"])).toMatchObject({
      n: 0,
      successes: 0,
    });
  });

  it("materializes the 128-segment run cap in one real D1 batch", async () => {
    const capacityRunId = "arun-s5-capacity";
    expect(
      await store.claimRun(
        {
          id: capacityRunId,
          projectId,
          pool: "all",
          source: "admin",
          sourcePolicyVersion: "v2",
          sourcePolicyHash: policyHash,
          configSnapshotText: JSON.stringify({ schema: 1 }),
          configHash: policyHash,
          trainWindowStart: 600,
          trainWindowEnd: 700,
          holdoutWindowStart: 600,
          holdoutWindowEnd: 700,
          createdAt: 700,
        },
        {
          id: "audit-run-capacity-created",
          projectId,
          actorKeyId: null,
          actorPseudonym: "system",
          action: "adaptive_run_created",
          targetType: "adaptive_run",
          targetId: capacityRunId,
          beforeHash: null,
          afterHash: policyHash,
          reason: "claim capacity run",
          createdAt: 700,
        },
      ),
    ).toBe(true);
    const routes: Array<Omit<AdaptiveSegmentRouteRow, "runId" | "createdAt">> = Array.from(
      { length: 128 },
      (_, index) => ({
        segmentKey: JSON.stringify(["capacity", index]),
        selectedAlias: "glm-5.3-flash",
        safeAlias: "static:baseline",
        explorationAlias: null,
        samplesTrain: 40,
        rewardMean: 1,
        rewardLcb: 0.9,
        uncertainty: 0.1,
        successRate: 1,
        errorRate: 0,
        p95LatencyMs: 90,
        costPerSuccessMicrousd: 70,
        totalCostMicrousd: 2_800,
        confident: true,
      }),
    );
    expect(
      await store.materializeRun(
        capacityRunId,
        {
          trainCount: 5_120,
          holdoutCount: 2_560,
          staticHoldoutN: 1_280,
          learnedHoldoutN: 1_280,
          staticQualityLcb: 0.9,
          learnedQualityLcb: 0.9,
          staticRewardMean: 1,
          learnedRewardMean: 1,
          staticErrorRate: 0,
          learnedErrorRate: 0,
          staticP95LatencyMs: 100,
          learnedP95LatencyMs: 90,
          staticCostPerSuccessMicrousd: 100,
          learnedCostPerSuccessMicrousd: 70,
          costReductionBps: 3_000,
          costComponentsText: ledger,
          segmentCount: routes.length,
          decision: "eligible",
          rejectionCode: null,
          draftHash: "d".repeat(64),
        },
        routes,
        {
          id: "audit-run-capacity-materialized",
          projectId,
          actorKeyId: null,
          actorPseudonym: "system",
          action: "adaptive_run_materialized",
          targetType: "adaptive_run",
          targetId: capacityRunId,
          beforeHash: policyHash,
          afterHash: "d".repeat(64),
          reason: "materialize maximum segment count",
          createdAt: 710,
        },
        710,
      ),
    ).toBe(true);
    expect(await store.segmentRoutesForRun(capacityRunId)).toHaveLength(128);
  });

  it("loads experiment rewards against the pinned evidence window", async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO experiments
          (id, project_id, name, state, scope, control_selector,
           treatment_policy_version, treatment_policy_hash, allocation_bps,
           guardrails, created_at, started_at, stopped_at, stopped_reason, updated_at)
         VALUES ('exp-s5-reward', ?1, 'reward source', 'completed', 'request',
                 'static:baseline', 'v2', ?2, 5000, '{}', 790, 795, 890,
                 'completed for evidence', 890)`,
      ).bind(projectId, policyHash),
      env.DB.prepare(
        `INSERT INTO experiment_observations
          (experiment_id, request_id, project_id, cohort, policy_version,
           model_alias, task_class, success, error_code, duration_ms,
           estimated_microusd, created_at)
         VALUES ('exp-s5-reward', 'req-s5-reward', ?1, 'treatment', 'v2',
                 'glm-5.3-flash', 'classification', 1, NULL, 90, 70, 800)`,
      ).bind(projectId),
      env.DB.prepare(
        `INSERT INTO outcomes
          (id, project_id, request_id, experiment_id, cohort, signal_type,
           reward, validator_version, idempotency_key, created_at)
         VALUES ('out-s5-reward', ?1, 'req-s5-reward', 'exp-s5-reward',
                 'treatment', 'rating', 0.75, 'validator-v1', NULL, 850)`,
      ).bind(projectId),
    ]);

    const evidence = await store.loadExperimentEvidence(
      "server-key",
      projectId,
      1_000,
      900,
      10,
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({ requestId: "req-s5-reward", reward: 0.75 });

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO experiments
          (id, project_id, pool, name, state, scope, control_selector,
           treatment_policy_version, treatment_policy_hash, allocation_bps,
           guardrails, created_at, started_at, stopped_at, stopped_reason, updated_at)
         VALUES ('exp-s5-named', ?1, 'glm', 'named source', 'completed', 'request',
                 'static:baseline', 'v2', ?2, 5000, '{}', 791, 796, 891,
                 'completed for named evidence', 891)`,
      ).bind(projectId, policyHash),
      env.DB.prepare(
        `INSERT INTO experiment_observations
          (experiment_id, request_id, project_id, pool, cohort, policy_version,
           model_alias, task_class, success, error_code, duration_ms,
           estimated_microusd, created_at)
         VALUES ('exp-s5-named', 'req-s5-named', ?1, 'glm', 'treatment', 'v2',
                 'glm-5.3-flash', 'classification', 1, NULL, 90, 70, 801)`,
      ).bind(projectId),
    ]);
    const isolated = await store.loadExperimentEvidence("server-key", projectId, 1_000, 900, 10);
    expect(isolated.map((sample) => sample.requestId)).toEqual(["req-s5-reward"]);
    const namedEvidence = await store.loadExperimentEvidence("server-key", projectId, 1_000, 900, 10, "glm");
    expect(namedEvidence.map((sample) => sample.requestId)).toEqual(["req-s5-named"]);
  });

  it("retention deletes only the selected project", async () => {
    expect(await store.deleteOlderThan(projectId, 301)).toBe(3);
    const left = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM adaptive_observations WHERE project_id = ?1`,
    ).bind(projectId).first<{ n: number }>();
    expect(Number(left?.n ?? 0)).toBe(0);
  });
});

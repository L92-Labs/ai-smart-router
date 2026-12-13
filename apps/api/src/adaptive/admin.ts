/**
 * /v1/admin/adaptive — the Stage-5 operator surface (ADR-0011 D10).
 *
 * Admin role + forbidden-header middleware; every query is scoped to the
 * authenticated key's project (cross-project ids are indistinguishable
 * 404s). Every mutation requires a bounded non-empty reason, records the
 * actor key id + pseudonym, and appends its adaptive audit row in the
 * same D1 transaction as the state change. Activation is operator-only
 * and never performed by the Workflow.
 */
import { Hono, type Context } from "hono";
import { RouterError } from "../errors";
import { authMiddleware, forbiddenHeadersMiddleware } from "../auth/middleware";
import type { AppContext } from "../middleware";
import { logger } from "../logger";
import { D1AdaptiveStore } from "./store";
import { parseAdaptiveConfigUpdate, ADAPTIVE_RUN_ID_RE, type AdaptiveRunRow } from "./types";
import { evaluateDeploymentDrift, inspectDeploymentDrift } from "./drift";
import { canonicalJson, pseudonymHex16, sha256Hex } from "../util/canonical";
import { isApplicationJson, readJsonBody } from "../util/body";
import { staticCatalog } from "../catalog/catalog";
import { MODEL_POOLS, type ModelPool } from "@ai-smart-router/shared";
import { validateRouterEnv } from "../env";

export const adaptiveAdmin = new Hono<AppContext>();

adaptiveAdmin.use("*", forbiddenHeadersMiddleware());
adaptiveAdmin.use("*", authMiddleware(["admin"]));

type Ctx = Context<AppContext>;

const ADMIN_BODY_MAX_BYTES = 8_192;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const REASON_MAX = 280;
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const EXPERIMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readObjectBody(c: Ctx): Promise<Record<string, unknown>> {
  const contentType = c.req.header("content-type") ?? "";
  if (!isApplicationJson(contentType)) {
    throw new RouterError("router_validation_failed", "content-type must be application/json");
  }
  const body = await readJsonBody(c.req.raw, ADMIN_BODY_MAX_BYTES);
  if (!isPlainObject(body)) {
    throw new RouterError("router_validation_failed", "request body must be a JSON object");
  }
  return body;
}

function rejectUnknownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new RouterError("router_validation_failed", `unknown field: ${key}`);
    }
  }
}

function requiredString(body: Record<string, unknown>, key: string, min: number, max: number): string {
  const value = body[key];
  if (typeof value !== "string" || value.length < min || value.length > max) {
    throw new RouterError(
      "router_validation_failed",
      `${key} must be a string of ${min}..${max} characters`,
    );
  }
  return value;
}

function requiredReason(body: Record<string, unknown>): string {
  return requiredString(body, "reason", 1, REASON_MAX);
}

function parsePool(value: unknown): ModelPool {
  if (value === undefined || value === "all") return "all";
  if (value === "glm" || value === "openai" || value === "anthropic") return value;
  throw new RouterError("router_validation_failed", "pool must be all, glm, openai, or anthropic");
}

function boundedLimit(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_LIST_LIMIT;
  if (!/^[0-9]+$/.test(raw)) {
    throw new RouterError("router_validation_failed", "limit must be a positive integer");
  }
  const n = Number(raw);
  if (n < 1 || n > MAX_LIST_LIMIT) {
    throw new RouterError("router_validation_failed", `limit must be in 1..${MAX_LIST_LIMIT}`);
  }
  return n;
}

interface ActorCtx {
  projectId: string;
  projectPseudonym: string;
  keyId: string;
  actorPseudonym: string;
  store: D1AdaptiveStore;
  nowMs: number;
}

function promotionDto(row: Awaited<ReturnType<D1AdaptiveStore["listPromotions"]>>[number]) {
  return {
    alias: row.alias,
    state: row.state,
    evidenceSource: row.evidenceSource,
    evidenceId: row.evidenceId,
    evidenceHash: row.evidenceHash,
    evidenceSampleCount: row.evidenceSampleCount,
    acceptedPseudonym: row.acceptedPseudonym,
    acceptReason: row.acceptReason,
    retiredPseudonym: row.retiredPseudonym,
    retireReason: row.retireReason,
    acceptedAt: row.acceptedAt,
    retiredAt: row.retiredAt,
    updatedAt: row.updatedAt,
  };
}

function runDto(row: NonNullable<Awaited<ReturnType<D1AdaptiveStore["findRun"]>>>) {
  return {
    id: row.id,
    pool: row.pool,
    source: row.source,
    state: row.state,
    decision: row.decision,
    rejectionCode: row.rejectionCode,
    failureCode: row.failureCode,
    sourcePolicyVersion: row.sourcePolicyVersion,
    sourcePolicyHash: row.sourcePolicyHash,
    configHash: row.configHash,
    trainWindowStart: row.trainWindowStart,
    trainWindowEnd: row.trainWindowEnd,
    holdoutWindowStart: row.holdoutWindowStart,
    holdoutWindowEnd: row.holdoutWindowEnd,
    trainCount: row.trainCount,
    holdoutCount: row.holdoutCount,
    staticHoldoutN: row.staticHoldoutN,
    learnedHoldoutN: row.learnedHoldoutN,
    staticQualityLcb: row.staticQualityLcb,
    learnedQualityLcb: row.learnedQualityLcb,
    staticRewardMean: row.staticRewardMean,
    learnedRewardMean: row.learnedRewardMean,
    staticErrorRate: row.staticErrorRate,
    learnedErrorRate: row.learnedErrorRate,
    staticP95LatencyMs: row.staticP95LatencyMs,
    learnedP95LatencyMs: row.learnedP95LatencyMs,
    staticCostPerSuccessMicrousd: row.staticCostPerSuccessMicrousd,
    learnedCostPerSuccessMicrousd: row.learnedCostPerSuccessMicrousd,
    costReductionBps: row.costReductionBps,
    costComponentsText: row.costComponentsText,
    segmentCount: row.segmentCount,
    draftHash: row.draftHash,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
    updatedAt: row.updatedAt,
  };
}

function deploymentDto(
  row: NonNullable<Awaited<ReturnType<D1AdaptiveStore["findDeploymentHead"]>>>,
) {
  return {
    runId: row.runId,
    state: row.state,
    sourcePolicyVersion: row.sourcePolicyVersion,
    sourcePolicyHash: row.sourcePolicyHash,
    previousPolicyVersion: row.previousPolicyVersion,
    previousPolicyHash: row.previousPolicyHash,
    activatedPseudonym: row.activatedPseudonym,
    activationReason: row.activationReason,
    activatedAt: row.activatedAt,
    revertedPseudonym: row.revertedPseudonym,
    revertReason: row.revertReason,
    revertedAt: row.revertedAt,
    updatedAt: row.updatedAt,
  };
}

async function actorCtx(c: Ctx): Promise<ActorCtx> {
  const auth = c.get("auth");
  if (auth === undefined) {
    throw new RouterError("router_internal_error", "authentication context missing");
  }
  return {
    projectId: auth.project.id,
    projectPseudonym: auth.project.pseudonym,
    keyId: auth.keyId,
    actorPseudonym: auth.actorPseudonym ?? await pseudonymHex16(auth.keyId),
    store: new D1AdaptiveStore(c.env.DB),
    nowMs: Date.now(),
  };
}

async function validateRunForDeployment(ctx: ActorCtx, run: AdaptiveRunRow) {
  if (run.state !== "eligible" || run.decision !== "eligible") {
    throw new RouterError("router_policy_denied", "only an eligible run can be deployed");
  }
  const policyHead = await ctx.store.acceptedPolicyHead(ctx.projectId);
  if (
    policyHead === null ||
    policyHead.version !== run.sourcePolicyVersion ||
    policyHead.docHash !== run.sourcePolicyHash
  ) {
    throw new RouterError("router_policy_denied", "accepted policy changed since the run; retrain first");
  }
  const segments = await ctx.store.segmentRoutesForRun(run.id);
  if (segments.length === 0) {
    throw new RouterError("router_policy_denied", "run has no materialized segment routes");
  }
  const learnedAliases = new Set<string>();
  for (const segment of segments) {
    if (segment.selectedAlias !== "static:baseline") learnedAliases.add(segment.selectedAlias);
    if (segment.explorationAlias !== null) learnedAliases.add(segment.explorationAlias);
  }
  const accepted = run.pool === "all"
    ? await ctx.store.acceptedAliases(ctx.projectId, [...learnedAliases])
    : await ctx.store.acceptedPoolAliases(ctx.projectId, run.pool, [...learnedAliases]);
  const currentAllowlist = new Set(await ctx.store.projectAllowlist(ctx.projectId));
  for (const alias of learnedAliases) {
    if (
      !accepted.has(alias) ||
      !currentAllowlist.has(alias) ||
      staticCatalog.byAlias(alias) === undefined ||
      (run.pool !== "all" && !(MODEL_POOLS[run.pool].aliases as readonly string[]).includes(alias))
    ) {
      throw new RouterError("router_policy_denied", `run alias is no longer promoted and eligible: ${alias}`);
    }
  }
  const { config } = await ctx.store.getConfig(ctx.projectId);
  if (!config.enabled) {
    throw new RouterError("router_policy_denied", "adaptive routing is disabled");
  }
  if (run.costReductionBps === null || run.costReductionBps < config.requiredCostReductionBps) {
    throw new RouterError("router_policy_denied", "run does not record the required cost reduction");
  }
  if (run.learnedQualityLcb === null || run.staticQualityLcb === null) {
    throw new RouterError("router_policy_denied", "run holdout evidence is incomplete");
  }
  if (run.staticHoldoutN < config.minHoldoutSamples || run.learnedHoldoutN < config.minHoldoutSamples) {
    throw new RouterError("router_policy_denied", "run holdout sample floor is not met");
  }
  if (run.learnedQualityLcb < run.staticQualityLcb - config.qualityMargin) {
    throw new RouterError("router_policy_denied", "run fails quality non-inferiority");
  }
  return policyHead;
}

// ---------------------------------------------------------------------------
// Evidence validation for promotion acceptance (ADR-0011 D6).

export type EvidenceValidation =
  | { ok: true; evidenceId: string; evidenceHash: string; sampleCount: number }
  | { ok: false; reason: string };

/** Stage-4 evidence: a completed experiment whose treatment arm served the alias. */
export async function validateStage4Evidence(
  store: D1AdaptiveStore,
  projectId: string,
  alias: string,
  evidenceId: string,
  pool: ModelPool = "all",
): Promise<EvidenceValidation> {
  if (!EXPERIMENT_ID_RE.test(evidenceId)) {
    return { ok: false, reason: "evidence id is not a valid experiment id" };
  }
  const experiment = await store.experimentById(projectId, evidenceId);
  if (experiment === null || experiment.projectId !== projectId) {
    return { ok: false, reason: "evidence experiment not found in this project" };
  }
  if (experiment.state !== "completed") {
    return { ok: false, reason: "evidence experiment is not completed" };
  }
  if (experiment.pool !== pool) {
    return { ok: false, reason: "evidence experiment belongs to another pool" };
  }
  const served = await store.experimentTreatmentAliasCount(evidenceId, alias, pool);
  if (served <= 0) {
    return { ok: false, reason: "treatment arm did not serve this alias" };
  }
  const counts = await store.experimentCohortAliasCounts(evidenceId, alias, pool);
  const hash = await sha256Hex(
    canonicalJson({
      experimentId: evidenceId,
      projectId,
      ...(pool === "all" ? {} : { pool }),
      alias,
      treatmentServed: served,
      treatmentTotal: counts.treatment,
      controlTotal: counts.control,
    }),
  );
  return { ok: true, evidenceId, evidenceHash: hash, sampleCount: served };
}

/** Stage-3 evidence: shadow evaluations for (project, alias) with a documented minimum. */
async function validateShadowEvidence(
  store: D1AdaptiveStore,
  projectId: string,
  alias: string,
): Promise<EvidenceValidation> {
  const SHADOW_MIN_SAMPLES = 20;
  const SHADOW_MIN_VALID_RATE = 0.95;
  const evidence = await store.shadowEvidence(projectId, alias);
  if (evidence.n < SHADOW_MIN_SAMPLES) {
    return {
      ok: false,
      reason: `shadow evidence below minimum sample (${evidence.n}/${SHADOW_MIN_SAMPLES})`,
    };
  }
  if (evidence.valid / evidence.n < SHADOW_MIN_VALID_RATE) {
    return {
      ok: false,
      reason: `shadow validator pass rate is below ${SHADOW_MIN_VALID_RATE}`,
    };
  }
  const hash = await sha256Hex(canonicalJson({ projectId, alias, ...evidence }));
  return {
    ok: true,
    evidenceId: `shadow:${alias}`,
    evidenceHash: hash,
    sampleCount: evidence.n,
  };
}

// ---------------------------------------------------------------------------
// Read endpoints.

adaptiveAdmin.get("/", async (c) => {
  const ctx = await actorCtx(c);
  const limit = boundedLimit(c.req.query("limit"));
  const [config, promotions, runs, deployment, audit] = await Promise.all([
    ctx.store.getConfig(ctx.projectId),
    ctx.store.listPromotions(ctx.projectId, limit, 0),
    ctx.store.listRuns(ctx.projectId, limit),
    ctx.store.findDeploymentHead(ctx.projectId),
    ctx.store.listAudit(ctx.projectId, limit),
  ]);
  let drift = null;
  if (deployment !== null && deployment.state === "active") {
    drift = await inspectDeploymentDrift(
      ctx.store,
      { id: deployment.id, projectId: deployment.projectId, activatedAt: deployment.activatedAt },
    ).catch(() => null);
  }
  const envValidation = validateRouterEnv(c.env);
  const environmentAllowed = envValidation.ok && envValidation.config.liveLearningEnabled;
  return c.json({
    config: config.config,
    configUpdatedAt: config.updatedAt,
    liveLearning: {
      environmentAllowed,
      projectEnabled: config.config.enabled,
      effective: environmentAllowed && config.config.enabled,
    },
    promotions: promotions.map(promotionDto),
    runs: runs.map(runDto),
    deployment: deployment === null ? null : deploymentDto(deployment),
    drift,
    audit,
  });
});

adaptiveAdmin.get("/runs/:id", async (c) => {
  const ctx = await actorCtx(c);
  const id = c.req.param("id");
  if (!ADAPTIVE_RUN_ID_RE.test(id)) {
    throw new RouterError("router_not_found", "adaptive run not found");
  }
  const run = await ctx.store.findRun(ctx.projectId, id);
  if (run === null) throw new RouterError("router_not_found", "adaptive run not found");
  const segments = await ctx.store.segmentRoutesForRun(run.id);
  return c.json({ run: runDto(run), segments });
});

adaptiveAdmin.get("/audit", async (c) => {
  const ctx = await actorCtx(c);
  const limit = boundedLimit(c.req.query("limit"));
  const beforeRaw = c.req.query("before");
  const beforeIdRaw = c.req.query("before_id");
  let before: { createdAt: number; id: string } | undefined;
  if ((beforeRaw === undefined) !== (beforeIdRaw === undefined)) {
    throw new RouterError("router_validation_failed", "before and before_id must be provided together");
  }
  if (beforeRaw !== undefined && beforeRaw !== "" && beforeIdRaw !== undefined) {
    if (!/^[0-9]+$/.test(beforeRaw)) {
      throw new RouterError("router_validation_failed", "before must be an epoch-milliseconds integer");
    }
    if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(beforeIdRaw)) {
      throw new RouterError("router_validation_failed", "before_id has an invalid shape");
    }
    before = { createdAt: Number(beforeRaw), id: beforeIdRaw };
  }
  const audit = await ctx.store.listAudit(ctx.projectId, limit, before);
  const last = audit[audit.length - 1];
  return c.json({
    audit,
    limit,
    next:
      audit.length < limit || last === undefined
        ? null
        : { before: last.createdAt, before_id: last.id },
  });
});

// ---------------------------------------------------------------------------
// Config mutation.

adaptiveAdmin.post("/config", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  const { reason, ...rest } = body;
  if (typeof reason !== "string" || reason.length < 1 || reason.length > REASON_MAX) {
    throw new RouterError("router_validation_failed", "reason must be a string of 1..280 characters");
  }
  const update = parseAdaptiveConfigUpdate(rest);
  if (update === null) {
    throw new RouterError("router_validation_failed", "adaptive config failed strict validation");
  }
  const before = await ctx.store.getConfig(ctx.projectId);
  const beforeHash = await sha256Hex(canonicalJson(before.config));
  await ctx.store.updateConfig(
    ctx.projectId,
    {
      enabled: update.enabled ? 1 : 0,
      minTrainSamples: update.minTrainSamples,
      minHoldoutSamples: update.minHoldoutSamples,
      qualityMargin: update.qualityMargin,
      maxUncertainty: update.maxUncertainty,
      holdoutBps: update.holdoutBps,
      explorationBps: update.explorationBps,
      driftMinSamples: update.driftMinSamples,
      driftMaxQualityDrop: update.driftMaxQualityDrop,
      driftMaxErrorDelta: update.driftMaxErrorDelta,
      requiredCostReductionBps: update.requiredCostReductionBps,
      retentionDays: update.retentionDays,
      updatedByKeyId: ctx.keyId,
      updatedAt: ctx.nowMs,
    },
    {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      actorKeyId: ctx.keyId,
      actorPseudonym: ctx.actorPseudonym,
      action: "adaptive_config_updated",
      targetType: "adaptive_config",
      targetId: ctx.projectId,
      beforeHash,
      afterHash: await sha256Hex(canonicalJson(update)),
      reason,
      createdAt: ctx.nowMs,
    },
  );
  logger.info(c, "adaptive_config_updated", { project: ctx.projectPseudonym });
  return c.json({ ok: true, config: update });
});

// ---------------------------------------------------------------------------
// Promotion mutations.

adaptiveAdmin.get("/promotions", async (c) => {
  const ctx = await actorCtx(c);
  const pool = parsePool(c.req.query("pool"));
  const limit = boundedLimit(c.req.query("limit"));
  const promotions = pool === "all"
    ? await ctx.store.listPromotions(ctx.projectId, limit, 0)
    : await ctx.store.listPoolPromotions(ctx.projectId, pool, limit, 0);
  return c.json({ pool, promotions: promotions.map(promotionDto) });
});

adaptiveAdmin.post("/promotions/accept", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["pool", "alias", "evidence_source", "evidence_id", "reason"]);
  const pool = parsePool(body.pool);
  const reason = requiredReason(body);
  const alias = requiredString(body, "alias", 1, 128);
  if (!ALIAS_RE.test(alias)) {
    throw new RouterError("router_validation_failed", "alias must match the identifier shape");
  }
  const allowlist = await ctx.store.projectAllowlist(ctx.projectId);
  if (!allowlist.includes(alias) || staticCatalog.byAlias(alias) === undefined) {
    throw new RouterError("router_policy_denied", "alias is not in the current project catalog allowlist");
  }
  if (pool !== "all" && !(MODEL_POOLS[pool].aliases as readonly string[]).includes(alias)) {
    throw new RouterError("router_policy_denied", "alias is not a member of this model pool");
  }
  const source = body.evidence_source;
  if (source !== "shadow_report" && source !== "stage4_experiment") {
    throw new RouterError("router_validation_failed", "evidence_source must be shadow_report or stage4_experiment");
  }
  if (pool !== "all" && source !== "stage4_experiment") {
    throw new RouterError("router_policy_denied", "named pools require matching Stage-4 experiment evidence");
  }

  const validation =
    source === "stage4_experiment"
      ? await validateStage4Evidence(
          ctx.store,
          ctx.projectId,
          alias,
          typeof body.evidence_id === "string" ? body.evidence_id : "",
          pool,
        )
      : await validateShadowEvidence(ctx.store, ctx.projectId, alias);
  if (!validation.ok) {
    throw new RouterError("router_policy_denied", validation.reason);
  }

  const promotion = {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      alias,
      evidenceSource: source,
      evidenceId: validation.evidenceId,
      evidenceHash: validation.evidenceHash,
      evidenceSampleCount: validation.sampleCount,
      acceptedByKeyId: ctx.keyId,
      acceptedPseudonym: ctx.actorPseudonym,
      acceptReason: reason,
      acceptedAt: ctx.nowMs,
    };
  const audit = {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      actorKeyId: ctx.keyId,
      actorPseudonym: ctx.actorPseudonym,
      action: "model_promotion_accepted",
      targetType: "model_promotion",
      targetId: pool === "all" ? alias : `${pool}:${alias}`,
      beforeHash: null,
      afterHash: validation.evidenceHash,
      reason,
      createdAt: ctx.nowMs,
    } as const;
  const ok = pool === "all"
    ? await ctx.store.acceptPromotion(promotion, audit)
    : await ctx.store.acceptPoolPromotion(pool, promotion, audit);
  if (!ok) {
    throw new RouterError("router_policy_denied", "alias is already an accepted promotion");
  }
  logger.info(c, "model_promotion_accepted", { project: ctx.projectPseudonym, pool, alias });
  return c.json({ ok: true, pool, alias, evidence: { source, id: validation.evidenceId, sampleCount: validation.sampleCount } }, 201);
});

adaptiveAdmin.post("/promotions/retire", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["pool", "alias", "reason"]);
  const pool = parsePool(body.pool);
  const reason = requiredReason(body);
  const alias = requiredString(body, "alias", 1, 128);
  if (!ALIAS_RE.test(alias)) {
    throw new RouterError("router_validation_failed", "alias must match the identifier shape");
  }
  const audit = {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      actorKeyId: ctx.keyId,
      actorPseudonym: ctx.actorPseudonym,
      action: "model_promotion_retired",
      targetType: "model_promotion",
      targetId: pool === "all" ? alias : `${pool}:${alias}`,
      beforeHash: null,
      afterHash: null,
      reason,
      createdAt: ctx.nowMs,
    } as const;
  const args = [
    ctx.projectId,
    alias,
    { keyId: ctx.keyId, pseudonym: ctx.actorPseudonym },
    reason,
    audit,
    ctx.nowMs,
  ] as const;
  const ok = pool === "all"
    ? await ctx.store.retirePromotion(...args)
    : await ctx.store.retirePoolPromotion(ctx.projectId, pool, alias, args[2], reason, audit, ctx.nowMs);
  if (!ok) {
    throw new RouterError("router_policy_denied", "alias is not a currently accepted promotion");
  }
  logger.info(c, "model_promotion_retired", { project: ctx.projectPseudonym, pool, alias });
  return c.json({ ok: true, pool, alias, state: "retired" });
});

// ---------------------------------------------------------------------------
// Run trigger + activation + revert + drift.

adaptiveAdmin.post("/runs", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["reason", "pool"]);
  const reason = requiredReason(body);
  const pool = parsePool(body.pool);
  const workflow = c.env.ADAPTIVE_WORKFLOW;
  if (workflow === undefined) {
    throw new RouterError("router_config_error", "adaptive workflow binding is not configured");
  }
  const runId = `arun-${crypto.randomUUID()}`;
  try {
    await workflow.create({
      id: runId,
      params: { projectId: ctx.projectId, runId, source: "admin", pool },
    });
  } catch {
    throw new RouterError("router_policy_denied", "run could not be created; retry");
  }
  await ctx.store.appendAudit({
    id: crypto.randomUUID(),
    projectId: ctx.projectId,
    actorKeyId: ctx.keyId,
    actorPseudonym: ctx.actorPseudonym,
    action: "adaptive_run_created",
    targetType: "adaptive_run",
    targetId: runId,
    beforeHash: null,
    afterHash: null,
    reason,
    createdAt: ctx.nowMs,
  });
  logger.info(c, "adaptive_run_triggered", { project: ctx.projectPseudonym, run: runId, pool });
  return c.json({ ok: true, runId, pool }, 202);
});

adaptiveAdmin.post("/activate", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["run_id", "reason"]);
  const reason = requiredReason(body);
  const runId = requiredString(body, "run_id", 6, 140);
  if (!ADAPTIVE_RUN_ID_RE.test(runId)) {
    throw new RouterError("router_not_found", "adaptive run not found");
  }

  const run = await ctx.store.findRun(ctx.projectId, runId);
  if (run === null) throw new RouterError("router_not_found", "adaptive run not found");
  if (run.pool !== "all") {
    throw new RouterError("router_policy_denied", "named-pool runs cannot activate the all-pool head");
  }
  const policyHead = await validateRunForDeployment(ctx, run);

  const active = await ctx.store.findActiveDeployment(ctx.projectId);
  if (active !== null) {
    throw new RouterError("router_policy_denied", "an active deployment exists; revert it first");
  }

  const ok = await ctx.store.activateDeployment(
    {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      runId: run.id,
      sourcePolicyVersion: run.sourcePolicyVersion,
      sourcePolicyHash: run.sourcePolicyHash,
      previousPolicyVersion: policyHead.version,
      previousPolicyHash: policyHead.docHash,
      activatedByKeyId: ctx.keyId,
      activatedPseudonym: ctx.actorPseudonym,
      activationReason: reason,
      activatedAt: ctx.nowMs,
      updatedAt: ctx.nowMs,
    },
    {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      actorKeyId: ctx.keyId,
      actorPseudonym: ctx.actorPseudonym,
      action: "adaptive_activated",
      targetType: "adaptive_deployment",
      targetId: run.id,
      beforeHash: run.sourcePolicyHash,
      afterHash: run.draftHash,
      reason,
      createdAt: ctx.nowMs,
    },
  );
  if (!ok) {
    throw new RouterError("router_policy_denied", "activation changed concurrently; retry");
  }
  logger.info(c, "adaptive_activated", { project: ctx.projectPseudonym, run: run.id });
  return c.json({ ok: true, runId: run.id, state: "active" });
});

adaptiveAdmin.post("/revert", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["reason"]);
  const reason = requiredReason(body);
  const ok = await ctx.store.revertDeployment(
    ctx.projectId,
    { keyId: ctx.keyId, pseudonym: ctx.actorPseudonym },
    reason,
    {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      actorKeyId: ctx.keyId,
      actorPseudonym: ctx.actorPseudonym,
      action: "adaptive_reverted",
      targetType: "adaptive_deployment",
      targetId: ctx.projectId,
      beforeHash: null,
      afterHash: null,
      reason,
      createdAt: ctx.nowMs,
    },
    ctx.nowMs,
  );
  if (!ok) {
    throw new RouterError("router_policy_denied", "no active deployment to revert");
  }
  logger.info(c, "adaptive_reverted", { project: ctx.projectPseudonym });
  return c.json({ ok: true, state: "reverted" });
});

// Named-pool staging is separate from the immutable serving epoch. A staged
// head alone never serves; the rollout gate defaults to zero basis points.
adaptiveAdmin.get("/pool-deployments", async (c) => {
  const ctx = await actorCtx(c);
  const pool = parsePool(c.req.query("pool"));
  if (pool === "all") {
    throw new RouterError("router_validation_failed", "a named pool is required");
  }
  return c.json({ pool, deployment: await ctx.store.findPoolDeploymentHead(ctx.projectId, pool) });
});

adaptiveAdmin.get("/pool-serving", async (c) => {
  const ctx = await actorCtx(c);
  const pool = parsePool(c.req.query("pool"));
  if (pool === "all") throw new RouterError("router_validation_failed", "a named pool is required");
  const [deployment, serving, canaryBps, promotions, adaptiveConfig] = await Promise.all([
    ctx.store.findPoolDeploymentHead(ctx.projectId, pool),
    ctx.store.findActivePoolServing(ctx.projectId, pool),
    ctx.store.poolCanaryBps(ctx.projectId, pool),
    ctx.store.listPoolPromotions(ctx.projectId, pool, 50, 0),
    ctx.store.getConfig(ctx.projectId),
  ]);
  const drift = serving === null ? null : await inspectDeploymentDrift(ctx.store, serving).catch(() => null);
  const env = validateRouterEnv(c.env);
  return c.json({
    pool, deployment, serving, canaryBps, drift, promotions: promotions.map(promotionDto),
    globalEnabled: env.ok && env.config.liveLearningEnabled,
    effectiveServing: serving !== null && canaryBps > 0 && adaptiveConfig.config.enabled && env.ok && env.config.liveLearningEnabled,
  });
});

adaptiveAdmin.post("/pool-serving/activate", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["pool", "reason"]);
  const pool = parsePool(body.pool);
  if (pool === "all") throw new RouterError("router_validation_failed", "a named pool is required");
  const reason = requiredReason(body);
  const head = await ctx.store.findPoolDeploymentHead(ctx.projectId, pool);
  if (head === null || head.state !== "staged") {
    throw new RouterError("router_policy_denied", "no staged head exists for this pool");
  }
  const servingId = crypto.randomUUID();
  const ok = await ctx.store.activatePoolServing({
    id: servingId, projectId: ctx.projectId, pool, deploymentId: head.id,
    runId: head.runId, actorKeyId: ctx.keyId, actorPseudonym: ctx.actorPseudonym,
    reason, nowMs: ctx.nowMs,
  }, crypto.randomUUID());
  if (!ok) throw new RouterError("router_policy_denied", "named-pool activation evidence changed");
  logger.info(c, "adaptive_pool_activated", { project: ctx.projectPseudonym, pool, run: head.runId });
  return c.json({ ok: true, pool, servingId, canaryBps: await ctx.store.poolCanaryBps(ctx.projectId, pool) }, 201);
});

adaptiveAdmin.post("/pool-serving/canary", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["pool", "canary_bps", "reason"]);
  const pool = parsePool(body.pool);
  if (pool === "all") throw new RouterError("router_validation_failed", "a named pool is required");
  const reason = requiredReason(body);
  const canaryBps = body.canary_bps;
  if (typeof canaryBps !== "number" || !Number.isInteger(canaryBps) || canaryBps < 0 || canaryBps > 500) {
    throw new RouterError("router_validation_failed", "canary_bps must be an integer in 0..500");
  }
  if (canaryBps > 0) {
    const env = validateRouterEnv(c.env);
    if (!env.ok || !env.config.liveLearningEnabled ||
      await ctx.store.findActivePoolServing(ctx.projectId, pool) === null) {
      throw new RouterError("router_policy_denied", "live learning and an active serving epoch are required");
    }
  }
  const ok = await ctx.store.setPoolCanaryBps(
    ctx.projectId, pool, canaryBps,
    { keyId: ctx.keyId, pseudonym: ctx.actorPseudonym }, reason, crypto.randomUUID(), ctx.nowMs,
  );
  if (!ok) throw new RouterError("router_policy_denied", "could not update named-pool rollout");
  logger.info(c, "adaptive_pool_canary_updated", { project: ctx.projectPseudonym, pool, canaryBps });
  return c.json({ ok: true, pool, canaryBps });
});

adaptiveAdmin.post("/pool-serving/revert", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["pool", "reason"]);
  const pool = parsePool(body.pool);
  if (pool === "all") throw new RouterError("router_validation_failed", "a named pool is required");
  const reason = requiredReason(body);
  const ok = await ctx.store.revertPoolServing(
    ctx.projectId, pool, { keyId: ctx.keyId, pseudonym: ctx.actorPseudonym },
    reason, crypto.randomUUID(), ctx.nowMs,
  );
  if (!ok) throw new RouterError("router_policy_denied", "no active serving epoch for this pool");
  logger.info(c, "adaptive_pool_serving_reverted", { project: ctx.projectPseudonym, pool });
  return c.json({ ok: true, pool, state: "reverted", canaryBps: 0 });
});

adaptiveAdmin.post("/pool-deployments/stage", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["pool", "run_id", "reason"]);
  const pool = parsePool(body.pool);
  if (pool === "all") {
    throw new RouterError("router_validation_failed", "a named pool is required");
  }
  const reason = requiredReason(body);
  const runId = requiredString(body, "run_id", 6, 140);
  if (!ADAPTIVE_RUN_ID_RE.test(runId)) {
    throw new RouterError("router_not_found", "adaptive run not found");
  }
  const run = await ctx.store.findRun(ctx.projectId, runId);
  if (run === null) throw new RouterError("router_not_found", "adaptive run not found");
  if (run.pool !== pool) {
    throw new RouterError("router_policy_denied", "run belongs to another model pool");
  }
  const policyHead = await validateRunForDeployment(ctx, run);
  const ok = await ctx.store.stagePoolDeployment({
    id: crypto.randomUUID(),
    projectId: ctx.projectId,
    pool,
    runId,
    sourcePolicyVersion: run.sourcePolicyVersion,
    sourcePolicyHash: run.sourcePolicyHash,
    previousPolicyVersion: policyHead.version,
    previousPolicyHash: policyHead.docHash,
    stagedByKeyId: ctx.keyId,
    stagedPseudonym: ctx.actorPseudonym,
    stageReason: reason,
    stagedAt: ctx.nowMs,
    updatedAt: ctx.nowMs,
  }, crypto.randomUUID());
  if (!ok) {
    throw new RouterError("router_policy_denied", "staging evidence changed or a staged head exists");
  }
  logger.info(c, "adaptive_pool_staged", { project: ctx.projectPseudonym, pool, run: runId });
  return c.json({ ok: true, pool, runId, state: "staged", serving: false }, 201);
});

adaptiveAdmin.post("/pool-deployments/revert", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["pool", "reason"]);
  const pool = parsePool(body.pool);
  if (pool === "all") {
    throw new RouterError("router_validation_failed", "a named pool is required");
  }
  const reason = requiredReason(body);
  const ok = await ctx.store.revertPoolDeployment(
    ctx.projectId,
    pool,
    { keyId: ctx.keyId, pseudonym: ctx.actorPseudonym },
    reason,
    crypto.randomUUID(),
    ctx.nowMs,
  );
  if (!ok) {
    throw new RouterError("router_policy_denied", "no staged head exists for this pool");
  }
  logger.info(c, "adaptive_pool_reverted", { project: ctx.projectPseudonym, pool });
  return c.json({ ok: true, pool, state: "reverted", serving: false });
});

adaptiveAdmin.post("/drift/evaluate", async (c) => {
  const ctx = await actorCtx(c);
  const body = await readObjectBody(c);
  rejectUnknownFields(body, ["reason"]);
  requiredReason(body);
  const deployment = await ctx.store.findActiveDeployment(ctx.projectId);
  if (deployment === null) {
    throw new RouterError("router_policy_denied", "no active adaptive deployment");
  }
  const result = await evaluateDeploymentDrift(
    ctx.store,
    { id: deployment.id, projectId: deployment.projectId, activatedAt: deployment.activatedAt },
    ctx.nowMs,
  );
  logger.info(c, "adaptive_drift_evaluation", {
    project: ctx.projectPseudonym,
    decision: result.decision,
    reverted: result.reverted,
  });
  return c.json(result);
});

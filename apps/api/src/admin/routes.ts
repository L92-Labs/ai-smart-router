/**
 * POST/GET /v1/admin — the Stage-4 operator control plane (ADR-0010 D4).
 *
 * Admin role + forbidden-header middleware; every query is scoped to the
 * authenticated key's project (cross-project ids are indistinguishable
 * from missing ones). Every mutation requires a bounded non-empty
 * reason, verifies canonical hashes, uses explicit state preconditions
 * (conditional updates), and appends its audit row in the same D1
 * transaction. Publish/rollback additionally invalidate the project's
 * KV policy snapshot with an observed detached promise — publication is
 * data-only, no application deployment.
 */
import { Hono, type Context } from "hono";
import { MODEL_POOLS, type ModelPool } from "@ai-smart-router/shared";
import { RouterError } from "../errors";
import { authMiddleware, forbiddenHeadersMiddleware } from "../auth/middleware";
import type { AppContext } from "../middleware";
import { safeWaitUntil } from "../middleware";
import { logger } from "../logger";
import { storesFor } from "../db/repositories";
import {
  D1ExperimentStore,
  type ExperimentStore,
} from "../experiments/store";
import type {
  AuditEventWrite,
  ExperimentRecord,
  ExperimentTerminalState,
  Guardrails,
} from "../experiments/types";
import {
  EXPERIMENT_CONTROL_SELECTOR,
  EXPERIMENT_MAX_ALLOCATION_BPS,
  EXPERIMENT_MIN_ALLOCATION_BPS,
  parseGuardrails,
} from "../experiments/types";
import {
  collectEvidence,
  evaluateExperimentGuardrails,
  evaluateGuardrails,
} from "../experiments/guardrails";
import { D1PolicyAdminStore, type PolicyAdminStore } from "./store";
import { policyDocHash, policySnapshotKey } from "../policy/loader";
import { validatePolicyDocument, type PolicyDocument } from "../routing/policy";
import { canonicalJson, pseudonymHex16 } from "../util/canonical";
import { isApplicationJson, readJsonBody } from "../util/body";
import { D1ActivityStore, type RequestActivityRow } from "../activity/store";
import { readCatalogStatus } from "../catalog/sync";
import { staticCatalog } from "../catalog/catalog";
import { D1PoolDefaultStore } from "../catalog/pool-default";
import { D1ShadowStore } from "../shadow/store";
import { buildPromotionReport } from "../shadow/report";
import { D1ApiKeyAdminStore } from "./keys";
import {
  D1TaskRouteStore,
  isTaskRouteKey,
} from "../routing/task-routes";
import {
  BUILTIN_ROUTING_PROFILES,
  D1RoutingProfileStore,
  isModelPool,
  isProfileId,
  parseProviderPool,
} from "../routing/profiles";
import { providerCreditsStatus } from "./credits";

export const admin = new Hono<AppContext>();

admin.use("*", forbiddenHeadersMiddleware());
admin.use("*", authMiddleware(["admin"]));

type Ctx = Context<AppContext>;

/** Small mutation bodies (everything except policy documents). */
const ADMIN_BODY_MAX_BYTES = 8_192;
/** Draft policy documents are bounded but larger than simple commands. */
const ADMIN_POLICY_BODY_MAX_BYTES = 131_072;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const MAX_LIST_OFFSET = 10_000;
const REASON_MAX = 280;
const POLICY_VERSION_RE = /^v[0-9]+$/;
const NAME_MAX = 128;
const EXPERIMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ACTIVITY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Strict bounded-body helpers (unknown fields are rejected everywhere).

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readObjectBody(c: Ctx, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = c.req.header("content-type") ?? "";
  if (!isApplicationJson(contentType)) {
    throw new RouterError("router_validation_failed", "content-type must be application/json");
  }
  const body = await readJsonBody(c.req.raw, maxBytes);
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

function requiredString(
  body: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): string {
  const value = body[key];
  if (typeof value !== "string" || value.length < min || value.length > max) {
    throw new RouterError(
      "router_validation_failed",
      `${key} must be a string of ${min}..${max} characters`,
    );
  }
  return value;
}

function requiredInt(body: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RouterError("router_validation_failed", `${key} must be an integer in ${min}..${max}`);
  }
  return value;
}

/** Bounded non-empty mutation reason (required for every mutation). */
function requiredReason(body: Record<string, unknown>): string {
  return requiredString(body, "reason", 1, REASON_MAX);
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

function boundedOffset(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 0;
  if (!/^[0-9]+$/.test(raw)) {
    throw new RouterError("router_validation_failed", "offset must be a non-negative integer");
  }
  const n = Number(raw);
  if (n > MAX_LIST_OFFSET) {
    throw new RouterError("router_validation_failed", `offset must be <= ${MAX_LIST_OFFSET}`);
  }
  return n;
}

function optionalEpoch(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[0-9]{1,16}$/.test(raw)) {
    throw new RouterError("router_validation_failed", `${name} must be an epoch millisecond integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new RouterError("router_validation_failed", `${name} is outside the safe integer range`);
  }
  return value;
}

function optionalQuery(raw: string | undefined, name: string, max: number): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const hasControl = [...raw].some((char) => {
    const code = char.charCodeAt(0);
    return code <= 31 || code === 127;
  });
  if (raw.length > max || hasControl) {
    throw new RouterError("router_validation_failed", `${name} must be at most ${max} printable characters`);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Route handler context helpers.

interface AdminCtx {
  projectId: string;
  projectPseudonym: string;
  keyId: string;
  actorPseudonym: string;
  experiments: ExperimentStore;
  policyAdmin: PolicyAdminStore;
  nowMs: number;
}

function adminCtx(c: Ctx): AdminCtx {
  const auth = c.get("auth");
  if (auth === undefined) {
    throw new RouterError("router_internal_error", "authentication context missing");
  }
  return {
    projectId: auth.project.id,
    projectPseudonym: auth.project.pseudonym,
    keyId: auth.keyId,
    actorPseudonym: auth.actorPseudonym ?? "",
    experiments: new D1ExperimentStore(c.env.DB),
    policyAdmin: new D1PolicyAdminStore(c.env.DB),
    nowMs: Date.now(),
  };
}

async function withActor(ctx: AdminCtx): Promise<AdminCtx> {
  return ctx.actorPseudonym === ""
    ? { ...ctx, actorPseudonym: await pseudonymHex16(ctx.keyId) }
    : ctx;
}

function auditEvent(
  ctx: AdminCtx,
  action: AuditEventWrite["action"],
  targetType: AuditEventWrite["targetType"],
  targetId: string,
  beforeHash: string | null,
  afterHash: string | null,
  reason: string,
): AuditEventWrite {
  return {
    id: crypto.randomUUID(),
    projectId: ctx.projectId,
    actorKeyId: ctx.keyId,
    actorPseudonym: ctx.actorPseudonym,
    action,
    targetType,
    targetId,
    beforeHash,
    afterHash,
    reason,
    createdAt: ctx.nowMs,
  };
}

/** Project-scoped experiment fetch; other projects' ids are 404s. */
async function findExperiment(ctx: AdminCtx, id: string): Promise<ExperimentRecord> {
  if (!EXPERIMENT_ID_RE.test(id)) {
    throw new RouterError("router_not_found", "experiment not found");
  }
  const record = await ctx.experiments.find(id);
  if (record === null || record.projectId !== ctx.projectId) {
    throw new RouterError("router_not_found", "experiment not found");
  }
  return record;
}

/** Validated policy row for a version, or a typed denial. */
async function loadValidatedPolicy(
  ctx: AdminCtx,
  version: string,
): Promise<{ docHash: string; policy: PolicyDocument; status: string }> {
  const row = await ctx.policyAdmin.policyForVersion(ctx.projectId, version);
  if (row === null) throw new RouterError("router_not_found", "policy version not found");
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.documentText) as unknown;
  } catch {
    throw new RouterError("router_policy_denied", "stored policy document is not valid JSON");
  }
  const policy = validatePolicyDocument(parsed);
  if (policy === null) {
    throw new RouterError("router_policy_denied", "stored policy document failed validation");
  }
  if ((await policyDocHash(policy)) !== row.docHash) {
    throw new RouterError("router_policy_denied", "stored policy hash does not match its document");
  }
  return { docHash: row.docHash, policy, status: row.status };
}

/** Delete the KV policy snapshot with an observed detached promise. */
function invalidatePolicySnapshot(c: Ctx, ctx: AdminCtx, version: string): void {
  safeWaitUntil(
    c,
    c.env.CACHE.delete(policySnapshotKey(ctx.projectId))
      .then(() => {
        logger.info(c, "policy_snapshot_invalidated", {
          project: ctx.projectPseudonym,
          policyVersion: version,
        });
      })
      .catch(() => {
        logger.warn(c, "policy_snapshot_invalidation_failed", {
          project: ctx.projectPseudonym,
          policyVersion: version,
        });
      }),
  );
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function activityDto(row: RequestActivityRow): Promise<Record<string, unknown>> {
  return {
    id: row.id,
    requestId: row.requestId,
    keyPseudonym: await pseudonymHex16(row.keyId),
    modelAlias: row.modelAlias,
    reason: row.reason,
    policyVersion: row.policyVersion,
    stream: row.stream,
    status: row.status,
    upstreamStatus: row.upstreamStatus,
    durationMs: row.durationMs,
    estimatedMicrousd: row.estimatedMicrousd,
    fallbackCount: row.fallbackCount,
    cacheStatus: row.cacheStatus,
    errorCode: row.errorCode,
    streamOutcome: row.streamOutcome,
    mode: row.mode,
    pool: row.pool,
    taskClass: row.taskClass,
    riskClass: row.riskClass,
    complexityScore: row.complexityScore,
    taskSubtype: row.taskSubtype,
    classifierSource: row.classifierSource,
    classifierConfidence: row.classifierConfidence,
    policySource: row.policySource,
    affinity: row.affinity,
    attempts: row.attempts,
    escalations: row.escalations,
    experimentId: row.experimentId,
    cohort: row.cohort,
    adaptiveRunId: row.adaptiveRunId,
    adaptiveCohort: row.adaptiveCohort,
    providerName: row.providerName,
    upstreamModel: row.upstreamModel,
    gatewayLogId: row.gatewayLogId,
    generationId: row.generationId,
    finishReason: row.finishReason,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens,
    cacheReadTokens: row.cacheReadTokens,
    timeToFirstTokenMs: row.timeToFirstTokenMs,
    actualMicrousd: row.actualMicrousd,
    costKind: row.costKind,
    attemptTimeline: safeJsonParse(row.attemptTimeline ?? "null"),
    routerDecisionMs: row.routerDecisionMs,
    upstreamHeadersMs: row.upstreamHeadersMs,
    upstreamTtftMs: row.upstreamTtftMs,
    providerRoutingMode: row.providerRoutingMode,
    openrouterLatencyMs: row.openrouterLatencyMs,
    openrouterGenerationMs: row.openrouterGenerationMs,
    openrouterModerationMs: row.openrouterModerationMs,
    openrouterNumFetches: row.openrouterNumFetches,
    openrouterRouter: row.openrouterRouter,
    openrouterUpstreamId: row.openrouterUpstreamId,
    openrouterServiceTier: row.openrouterServiceTier,
    createdAt: row.createdAt,
    contentCaptured: false,
  };
}

// ---------------------------------------------------------------------------
// Read endpoints.

admin.get("/catalog", async (c) => {
  const snapshot = await readCatalogStatus(c.env);
  return c.json({
    snapshot,
    stale: snapshot === null || snapshot.catalogVersion !== staticCatalog.version || Date.now() - snapshot.fetchedAt > 26 * 60 * 60 * 1000,
    safety: {
      routingSource: "compiled_allowlist",
      remoteMayAddModels: false,
      remoteMayChangeRouting: false,
    },
  });
});

// ---- Provider wallet + credential status (ADR-0028) -----------------------
// Values are server-side only: credential PRESENCE and OpenRouter wallet
// numbers reach the console, never the secrets themselves.

admin.get("/credits", async (c) => {
  const status = await providerCreditsStatus(c.env, c.req.raw.signal);
  return c.json(status);
});

admin.get("/shadow/report", async (c) => {
  const ctx = adminCtx(c);
  const alias = optionalQuery(c.req.query("alias"), "alias", 128);
  if (alias === undefined || staticCatalog.byAlias(alias)?.status !== "enabled") {
    throw new RouterError("router_validation_failed", "alias must be an enabled catalog alias");
  }
  const daysRaw = c.req.query("days") ?? "30";
  if (!/^[0-9]{1,3}$/.test(daysRaw) || Number(daysRaw) < 1 || Number(daysRaw) > 365) {
    throw new RouterError("router_validation_failed", "days must be an integer in 1..365");
  }
  const since = ctx.nowMs - Number(daysRaw) * 86_400_000;
  const rows = await new D1ShadowStore(c.env.DB).listEvaluations(ctx.projectId, alias, since);
  return c.json({
    alias,
    since,
    report: buildPromotionReport(rows),
    evaluations: rows.slice(-100).reverse().map((row) => ({
      jobId: row.jobId,
      requestId: row.requestId,
      primaryAlias: row.primaryAlias,
      shadowAlias: row.shadowAlias,
      taskClass: row.taskClass,
      primaryValid: row.primaryValid,
      shadowValid: row.shadowValid,
      shadowLatencyMs: row.shadowLatencyMs,
      providerStatus: row.providerStatus,
      failureCode: row.failureCode,
      estimatedMicrousd: row.estimatedMicrousd,
      actualMicrousd: row.actualMicrousd,
      contentCaptured: row.contentCaptured,
      createdAt: row.createdAt,
    })),
    contentCaptured: false,
  });
});

admin.get("/keys", async (c) => {
  const ctx = adminCtx(c);
  const keys = await new D1ApiKeyAdminStore(c.env.DB).list(ctx.projectId);
  return c.json({ keys: keys.map((key) => ({ ...key, current: key.id === ctx.keyId })), secretValuesReturned: false });
});

admin.post("/keys", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["role", "reason"]);
  const role = requiredString(body, "role", 1, 16);
  if (role !== "inference" && role !== "feedback" && role !== "admin") {
    throw new RouterError("router_validation_failed", "role must be inference, feedback, or admin");
  }
  const created = await new D1ApiKeyAdminStore(c.env.DB).create({
    projectId: ctx.projectId,
    role,
    actorKeyId: ctx.keyId,
    actorPseudonym: ctx.actorPseudonym,
    reason: requiredReason(body),
    nowMs: ctx.nowMs,
  });
  return c.json({ ...created, secretReturnedOnce: true }, 201);
});

admin.post("/keys/:id/revoke", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const id = c.req.param("id");
  if (id === ctx.keyId) throw new RouterError("router_policy_denied", "the current admin key cannot revoke itself");
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["reason"]);
  const revoked = await new D1ApiKeyAdminStore(c.env.DB).revoke({
    projectId: ctx.projectId,
    keyId: id,
    actorKeyId: ctx.keyId,
    actorPseudonym: ctx.actorPseudonym,
    reason: requiredReason(body),
    nowMs: ctx.nowMs,
  });
  if (!revoked) throw new RouterError("router_not_found", "active API key not found");
  return c.json({ revoked: true, keyId: id });
});

function experimentDto(record: ExperimentRecord): {
  id: string;
  pool: ModelPool;
  name: string;
  state: string;
  scope: string;
  controlSelector: string;
  treatmentPolicyVersion: string;
  treatmentPolicyHash: string;
  allocationBps: number;
  guardrails: Guardrails | null;
  guardrailsValid: boolean;
  createdAt: number;
  startedAt: number | null;
  stoppedAt: number | null;
  stoppedReason: string | null;
  updatedAt: number;
} {
  const guardrails = parseGuardrails(safeJsonParse(record.guardrailsText));
  return {
    id: record.id,
    pool: record.pool,
    name: record.name,
    state: record.state,
    scope: record.scope,
    controlSelector: record.controlSelector,
    treatmentPolicyVersion: record.treatmentPolicyVersion,
    treatmentPolicyHash: record.treatmentPolicyHash,
    allocationBps: record.allocationBps,
    guardrails,
    guardrailsValid: guardrails !== null,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    stoppedAt: record.stoppedAt,
    stoppedReason: record.stoppedReason,
    updatedAt: record.updatedAt,
  };
}

admin.get("/summary", async (c) => {
  const ctx = adminCtx(c);
  const auth = c.get("auth");
  const [accepted, policies, experiments, audit, poolAudit] = await Promise.all([
    storesFor(c.env).policies.findAcceptedPolicy(ctx.projectId),
    ctx.policyAdmin.listPolicies(ctx.projectId, DEFAULT_LIST_LIMIT, 0),
    ctx.experiments.list(ctx.projectId, DEFAULT_LIST_LIMIT),
    ctx.experiments.listAudit(ctx.projectId, DEFAULT_LIST_LIMIT),
    new D1PoolDefaultStore(c.env.DB).listAudit(ctx.projectId),
  ]);
  return c.json({
    project: {
      id: ctx.projectId,
      pseudonym: ctx.projectPseudonym,
      environment: auth?.project.environment ?? "",
      status: auth?.project.status ?? "",
      defaultMode: auth?.project.defaultMode ?? "",
      defaultPool: auth?.project.defaultPool ?? "all",
      shadow: auth?.project.shadow ?? null,
    },
    acceptedPolicy:
      accepted === null
        ? null
        : { version: accepted.version, docHash: accepted.docHash },
    policies,
    experiments: experiments.map(experimentDto),
    audit,
    poolAudit,
  });
});

admin.post("/project/default-pool", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const auth = c.get("auth");
  if (auth === undefined) throw new RouterError("router_internal_error", "authentication context missing");
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["pool", "reason"]);
  const requested = requiredString(body, "pool", 3, 9);
  const reason = requiredReason(body);
  if (requested !== "all" && !Object.hasOwn(MODEL_POOLS, requested)) {
    throw new RouterError("router_validation_failed", "unknown model pool");
  }
  const pool = requested as ModelPool;
  if (pool !== "all" && !auth.project.allowedModels.includes(MODEL_POOLS[pool].baseline)) {
    throw new RouterError("router_policy_denied", "project must permit the selected pool baseline");
  }
  const changed = await new D1PoolDefaultStore(c.env.DB).update({
    projectId: ctx.projectId,
    pool,
    actorPseudonym: ctx.actorPseudonym,
    reason,
    nowMs: ctx.nowMs,
  });
  return c.json({ pool, changed });
});

// ---- Task-route pins (ADR-0029) ------------------------------------------

admin.get("/task-routes", async (c) => {
  const ctx = adminCtx(c);
  const store = new D1TaskRouteStore(c.env.DB);
  const [routes, audit] = await Promise.all([
    store.list(ctx.projectId),
    store.listAudit(ctx.projectId, DEFAULT_LIST_LIMIT),
  ]);
  return c.json({ routes, audit });
});

// ---- Routing profiles ("scenarios", ADR-0031) -----------------------------

admin.get("/routing-profiles", async (c) => {
  const ctx = adminCtx(c);
  const store = new D1RoutingProfileStore(c.env.DB);
  const [profiles, audit, defaultProfileId] = await Promise.all([
    store.list(ctx.projectId),
    store.listAudit(ctx.projectId, DEFAULT_LIST_LIMIT),
    store.getDefaultProfileId(ctx.projectId),
  ]);
  const customIds = new Set(profiles.map((profile) => profile.profileId));
  const builtIns = BUILTIN_ROUTING_PROFILES.map((profile) => ({
    ...profile,
    shadowedByCustom: customIds.has(profile.id),
  }));
  return c.json({
    profiles: profiles.map((profile) => ({ ...profile, source: "custom" })),
    builtIns,
    audit,
    defaultProfileId,
  });
});

admin.post("/routing-profiles", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["profileId", "modelPool", "providerPool", "isDefault", "reason"]);
  const profileId = requiredString(body, "profileId", 1, 64);
  if (!isProfileId(profileId)) {
    throw new RouterError("router_validation_failed", "profileId must be a lowercase slug");
  }
  const reason = requiredReason(body);
  if (!isModelPool(body.modelPool)) {
    throw new RouterError("router_validation_failed", "modelPool must be all, glm, openai, or anthropic");
  }
  const providerPool = parseProviderPool(body.providerPool);
  if (providerPool === null) {
    throw new RouterError(
      "router_validation_failed",
      "providerPool must be 1..4 unique lanes from zai, openai, anthropic, openrouter",
    );
  }
  const isDefault = body.isDefault === undefined ? false : body.isDefault === true;
  if (typeof body.isDefault !== "undefined" && typeof body.isDefault !== "boolean") {
    throw new RouterError("router_validation_failed", "isDefault must be a boolean");
  }
  const result = await new D1RoutingProfileStore(c.env.DB).set({
    projectId: ctx.projectId,
    profileId,
    modelPool: body.modelPool,
    providerPool,
    isDefault,
    actorPseudonym: ctx.actorPseudonym,
    reason,
    nowMs: ctx.nowMs,
  });
  return c.json({ profileId, changed: result.changed, previous: result.before, isDefault });
});

admin.post("/routing-profiles/delete", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["profileId", "reason"]);
  const profileId = requiredString(body, "profileId", 1, 64);
  const reason = requiredReason(body);
  if (!isProfileId(profileId)) {
    throw new RouterError("router_validation_failed", "unknown routing profile id");
  }
  const deleted = await new D1RoutingProfileStore(c.env.DB).delete({
    projectId: ctx.projectId,
    profileId,
    actorPseudonym: ctx.actorPseudonym,
    reason,
    nowMs: ctx.nowMs,
  });
  if (!deleted) throw new RouterError("router_not_found", "routing profile not found");
  return c.json({ profileId, deleted: true });
});

// ---- Task-route pins (ADR-0029) ------------------------------------------

admin.post("/task-routes", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const auth = c.get("auth");
  if (auth === undefined) throw new RouterError("router_internal_error", "authentication context missing");
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["taskKey", "alias", "reason"]);
  const taskKey = requiredString(body, "taskKey", 1, 64);
  const reason = requiredReason(body);
  if (!isTaskRouteKey(taskKey)) {
    throw new RouterError("router_validation_failed", "unknown task family or subtype");
  }
  const rawAlias = body.alias;
  if (rawAlias !== null && (typeof rawAlias !== "string" || rawAlias.length === 0 || rawAlias.length > 128)) {
    throw new RouterError("router_validation_failed", "alias must be a string or null");
  }
  if (rawAlias !== null) {
    if (!auth.project.allowedModels.includes(rawAlias)) {
      throw new RouterError("router_policy_denied", "project does not permit the pinned alias");
    }
    if (staticCatalog.byAlias(rawAlias)?.status !== "enabled") {
      throw new RouterError("router_validation_failed", "alias must be an enabled catalog alias");
    }
  }
  const result = await new D1TaskRouteStore(c.env.DB).set({
    projectId: ctx.projectId,
    taskKey,
    alias: rawAlias,
    actorPseudonym: ctx.actorPseudonym,
    reason,
    nowMs: ctx.nowMs,
  });
  return c.json({ taskKey, alias: rawAlias, changed: result.changed, previous: result.oldAlias });
});

admin.get("/policies", async (c) => {
  const ctx = adminCtx(c);
  const limit = boundedLimit(c.req.query("limit"));
  const offset = boundedOffset(c.req.query("offset"));
  const policies = await ctx.policyAdmin.listPolicies(ctx.projectId, limit, offset);
  return c.json({ policies, limit, offset });
});

admin.get("/policies/:version", async (c) => {
  const ctx = adminCtx(c);
  const version = c.req.param("version");
  if (!POLICY_VERSION_RE.test(version)) {
    throw new RouterError("router_not_found", "policy version not found");
  }
  const row = await ctx.policyAdmin.policyForVersion(ctx.projectId, version);
  if (row === null) throw new RouterError("router_not_found", "policy version not found");
  // Stored raw JSON is never returned unless it re-validates.
  const policy = validatePolicyDocument(safeJsonParse(row.documentText));
  const documentValid = policy !== null && (await policyDocHash(policy)) === row.docHash;
  return c.json({
    version: row.version,
    status: row.status,
    docHash: row.docHash,
    createdAt: row.createdAt,
    acceptedAt: row.acceptedAt,
    createReason: row.createReason,
    documentValid,
    ...(documentValid && policy !== null ? { document: policy } : {}),
  });
});

admin.get("/experiments", async (c) => {
  const ctx = adminCtx(c);
  const limit = boundedLimit(c.req.query("limit"));
  const experiments = await ctx.experiments.list(ctx.projectId, limit);
  return c.json({ experiments: experiments.map(experimentDto), limit });
});

admin.get("/audit", async (c) => {
  const ctx = adminCtx(c);
  const limit = boundedLimit(c.req.query("limit"));
  const beforeRaw = c.req.query("before");
  let before: number | undefined;
  if (beforeRaw !== undefined && beforeRaw !== "") {
    if (!/^[0-9]+$/.test(beforeRaw)) {
      throw new RouterError("router_validation_failed", "before must be an epoch-milliseconds integer");
    }
    before = Number(beforeRaw);
  }
  const audit = await ctx.experiments.listAudit(ctx.projectId, limit, before);
  return c.json({ audit, limit });
});

admin.get("/activity", async (c) => {
  const ctx = adminCtx(c);
  const outcomeRaw = c.req.query("outcome");
  if (outcomeRaw !== undefined && outcomeRaw !== "success" && outcomeRaw !== "error") {
    throw new RouterError("router_validation_failed", "outcome must be success or error");
  }
  const from = optionalEpoch(c.req.query("from"), "from");
  const to = optionalEpoch(c.req.query("to"), "to");
  if (from !== undefined && to !== undefined && from > to) {
    throw new RouterError("router_validation_failed", "from must be less than or equal to to");
  }
  const limit = boundedLimit(c.req.query("limit"));
  const offset = boundedOffset(c.req.query("offset"));
  const model = optionalQuery(c.req.query("model"), "model", 128);
  const activityMode = optionalQuery(c.req.query("mode"), "mode", 64);
  const query = optionalQuery(c.req.query("q"), "q", 64);
  const rows = await new D1ActivityStore(c.env.DB).list(ctx.projectId, {
    limit,
    offset,
    ...(outcomeRaw === undefined ? {} : { outcome: outcomeRaw }),
    ...(model === undefined ? {} : { model }),
    ...(activityMode === undefined ? {} : { mode: activityMode }),
    ...(query === undefined ? {} : { query }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  });
  return c.json({
    items: await Promise.all(rows.map(activityDto)),
    page: { limit, offset, returned: rows.length, hasMore: rows.length === limit },
    privacy: { contentCaptured: false, costKind: "per_request_provenance" },
  });
});

admin.get("/activity/:id", async (c) => {
  const id = c.req.param("id");
  if (!ACTIVITY_ID_RE.test(id)) {
    throw new RouterError("router_not_found", "activity record not found");
  }
  const ctx = adminCtx(c);
  const row = await new D1ActivityStore(c.env.DB).find(ctx.projectId, id);
  if (row === null) {
    throw new RouterError("router_not_found", "activity record not found");
  }
  return c.json({ activity: await activityDto(row) });
});

// ---------------------------------------------------------------------------
// Policy mutations.

admin.post("/policies", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const body = await readObjectBody(c, ADMIN_POLICY_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["policy", "reason"]);
  const reason = requiredReason(body);
  if (!isPlainObject(body.policy)) {
    throw new RouterError("router_validation_failed", "policy must be an object");
  }
  const policy = validatePolicyDocument(body.policy);
  if (policy === null) {
    throw new RouterError("router_validation_failed", "policy document failed validation");
  }
  const documentText = canonicalJson(policy);
  const docHash = await policyDocHash(policy);
  const existing = await ctx.policyAdmin.policyForVersion(ctx.projectId, policy.version);
  if (existing !== null) {
    throw new RouterError(
      "router_policy_denied",
      "policy version already exists (documents are immutable)",
    );
  }
  await ctx.policyAdmin.createDraft(
    {
      id: crypto.randomUUID(),
      projectId: ctx.projectId,
      version: policy.version,
      documentText,
      docHash,
      createdByKeyId: ctx.keyId,
      createReason: reason,
      createdAt: ctx.nowMs,
    },
    auditEvent(ctx, "policy_draft_created", "policy", policy.version, null, docHash, reason),
  );
  logger.info(c, "policy_draft_created", {
    project: ctx.projectPseudonym,
    policyVersion: policy.version,
  });
  return c.json({ ok: true, version: policy.version, docHash, status: "draft" }, 201);
});

admin.post("/policies/:version/publish", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const version = c.req.param("version");
  if (!POLICY_VERSION_RE.test(version)) {
    throw new RouterError("router_not_found", "policy version not found");
  }
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["reason"]);
  const reason = requiredReason(body);

  const target = await loadValidatedPolicy(ctx, version);
  if (target.status !== "draft") {
    throw new RouterError("router_policy_denied", "only a draft policy can be published");
  }
  const currentAccepted = await storesFor(c.env).policies.findAcceptedPolicy(ctx.projectId);
  const beforeHash = currentAccepted?.docHash ?? null;

  const ok = await ctx.policyAdmin.acceptAndRetire(
    ctx.projectId,
    version,
    "draft",
    auditEvent(ctx, "policy_published", "policy", version, beforeHash, target.docHash, reason),
    ctx.nowMs,
  );
  if (!ok) {
    throw new RouterError("router_policy_denied", "policy changed concurrently; retry");
  }
  invalidatePolicySnapshot(c, ctx, version);
  logger.info(c, "policy_published", { project: ctx.projectPseudonym, policyVersion: version });
  return c.json({
    ok: true,
    version,
    status: "accepted",
    docHash: target.docHash,
    previousHash: beforeHash,
  });
});

admin.post("/policies/:version/rollback", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const version = c.req.param("version");
  if (!POLICY_VERSION_RE.test(version)) {
    throw new RouterError("router_not_found", "policy version not found");
  }
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["reason"]);
  const reason = requiredReason(body);

  const target = await loadValidatedPolicy(ctx, version);
  if (target.status !== "retired") {
    throw new RouterError(
      "router_policy_denied",
      "rollback target must be a previously accepted (retired) version",
    );
  }
  const currentAccepted = await storesFor(c.env).policies.findAcceptedPolicy(ctx.projectId);
  if (currentAccepted?.version === version) {
    throw new RouterError("router_policy_denied", "rollback target is already the accepted policy");
  }
  const beforeHash = currentAccepted?.docHash ?? null;

  const ok = await ctx.policyAdmin.acceptAndRetire(
    ctx.projectId,
    version,
    "retired",
    auditEvent(ctx, "policy_rollback", "policy", version, beforeHash, target.docHash, reason),
    ctx.nowMs,
  );
  if (!ok) {
    throw new RouterError("router_policy_denied", "policy changed concurrently; retry");
  }
  invalidatePolicySnapshot(c, ctx, version);
  logger.info(c, "policy_rollback", { project: ctx.projectPseudonym, policyVersion: version });
  return c.json({
    ok: true,
    version,
    status: "accepted",
    docHash: target.docHash,
    previousHash: beforeHash,
  });
});

// ---------------------------------------------------------------------------
// Experiment mutations.

admin.post("/experiments", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const auth = c.get("auth");
  if (auth === undefined) throw new RouterError("router_internal_error", "authentication context missing");
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(
    body,
    ["name", "pool", "scope", "treatment_policy_version", "allocation_bps", "guardrails", "reason"],
  );
  const reason = requiredReason(body);
  const poolValue = body.pool ?? "all";
  if (poolValue !== "all" && (typeof poolValue !== "string" || !Object.hasOwn(MODEL_POOLS, poolValue))) {
    throw new RouterError("router_validation_failed", "unknown model pool");
  }
  const pool = poolValue as ModelPool;
  if (pool !== "all" && !auth.project.allowedModels.includes(MODEL_POOLS[pool].baseline)) {
    throw new RouterError("router_policy_denied", "project must permit the experiment pool baseline");
  }
  const name = requiredString(body, "name", 1, NAME_MAX);
  if (body.scope !== "request" && body.scope !== "session") {
    throw new RouterError("router_validation_failed", "scope must be request or session");
  }
  const scope = body.scope;
  const treatmentVersion = requiredString(body, "treatment_policy_version", 2, 32);
  if (!POLICY_VERSION_RE.test(treatmentVersion)) {
    throw new RouterError("router_validation_failed", "treatment_policy_version must match v<seq>");
  }
  const allocationBps = requiredInt(
    body,
    "allocation_bps",
    EXPERIMENT_MIN_ALLOCATION_BPS,
    EXPERIMENT_MAX_ALLOCATION_BPS,
  );
  const guardrails = parseGuardrails(body.guardrails);
  if (guardrails === null) {
    throw new RouterError("router_validation_failed", "guardrails failed strict validation");
  }

  // Treatment must reference a currently accepted, hash-verified policy.
  const treatment = await loadValidatedPolicy(ctx, treatmentVersion);
  if (treatment.status !== "accepted") {
    throw new RouterError("router_policy_denied", "treatment policy must be currently accepted");
  }

  const id = crypto.randomUUID();
  const record: ExperimentRecord = {
    id,
    projectId: ctx.projectId,
    pool,
    name,
    state: "draft",
    scope,
    controlSelector: EXPERIMENT_CONTROL_SELECTOR,
    treatmentPolicyVersion: treatmentVersion,
    treatmentPolicyHash: treatment.docHash,
    allocationBps,
    guardrailsText: canonicalJson(guardrails),
    createdByKeyId: ctx.keyId,
    createdAt: ctx.nowMs,
    startedAt: null,
    stoppedAt: null,
    stoppedReason: null,
    updatedAt: ctx.nowMs,
  };
  await ctx.experiments.create(
    record,
    auditEvent(ctx, "experiment_created", "experiment", id, null, treatment.docHash, reason),
  );
  logger.info(c, "experiment_created", { project: ctx.projectPseudonym, experiment: id });
  return c.json({ ok: true, experiment: experimentDto(record) }, 201);
});

admin.post("/experiments/:id/start", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["reason"]);
  const reason = requiredReason(body);

  const record = await findExperiment(ctx, c.req.param("id"));
  if (record.state !== "draft") {
    throw new RouterError("router_policy_denied", "only a draft experiment can start");
  }
  const running = await ctx.experiments.findRunning(ctx.projectId);
  if (running !== null) {
    throw new RouterError("router_policy_denied", "another experiment is already running");
  }
  // Re-verify the treatment policy is still accepted with the same hash.
  const treatment = await loadValidatedPolicy(ctx, record.treatmentPolicyVersion);
  if (treatment.status !== "accepted" || treatment.docHash !== record.treatmentPolicyHash) {
    throw new RouterError(
      "router_policy_denied",
      "treatment policy is no longer the accepted matching version",
    );
  }
  if (parseGuardrails(safeJsonParse(record.guardrailsText)) === null) {
    throw new RouterError("router_policy_denied", "experiment guardrails are invalid");
  }

  const ok = await ctx.experiments.start(
    auditEvent(ctx, "experiment_started", "experiment", record.id, null, treatment.docHash, reason),
    ctx.nowMs,
  );
  if (!ok) {
    throw new RouterError("router_policy_denied", "experiment changed concurrently; retry");
  }
  logger.info(c, "experiment_started", { project: ctx.projectPseudonym, experiment: record.id });
  return c.json({ ok: true, id: record.id, state: "running" });
});

admin.post("/experiments/:id/stop", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["reason", "outcome"]);
  const reason = requiredReason(body);
  if (body.outcome !== undefined && body.outcome !== "stopped" && body.outcome !== "completed") {
    throw new RouterError("router_validation_failed", "outcome must be stopped or completed");
  }
  const outcome: ExperimentTerminalState =
    body.outcome === "completed" ? "completed" : "stopped";

  const record = await findExperiment(ctx, c.req.param("id"));
  if (record.state !== "running") {
    throw new RouterError("router_policy_denied", "only a running experiment can stop");
  }
  const ok = await ctx.experiments.stop(
    outcome,
    auditEvent(
      ctx,
      outcome === "completed" ? "experiment_completed" : "experiment_stopped",
      "experiment",
      record.id,
      null,
      null,
      reason,
    ),
    ctx.nowMs,
  );
  if (!ok) {
    throw new RouterError("router_policy_denied", "experiment changed concurrently; retry");
  }
  logger.info(c, "experiment_stopped", {
    project: ctx.projectPseudonym,
    experiment: record.id,
    outcome,
  });
  return c.json({ ok: true, id: record.id, state: outcome });
});

// ---------------------------------------------------------------------------
// Guardrail status (read) and evaluation (run, may stop).

admin.get("/experiments/:id/guardrails", async (c) => {
  const ctx = adminCtx(c);
  const record = await findExperiment(ctx, c.req.param("id"));
  const guardrails = parseGuardrails(safeJsonParse(record.guardrailsText));
  if (record.state !== "running" || guardrails === null) {
    return c.json({
      experimentId: record.id,
      state: record.state,
      guardrails,
      guardrailsValid: guardrails !== null,
      decision: { decision: "hold", breached: [] },
      evidence: null,
    });
  }
  const evidence = await collectEvidence(ctx.experiments, record.id);
  const decision = evaluateGuardrails(guardrails, evidence.control, evidence.treatment);
  return c.json({
    experimentId: record.id,
    state: record.state,
    guardrails,
    guardrailsValid: true,
    decision,
    evidence,
  });
});

admin.post("/experiments/:id/guardrails/evaluate", async (c) => {
  const ctx = await withActor(adminCtx(c));
  const body = await readObjectBody(c, ADMIN_BODY_MAX_BYTES);
  rejectUnknownFields(body, ["reason"]);
  const reason = requiredReason(body);
  const record = await findExperiment(ctx, c.req.param("id"));

  const evaluation = await evaluateExperimentGuardrails(
    ctx.experiments,
    record.id,
    ctx.nowMs,
    {
      keyId: ctx.keyId,
      pseudonym: ctx.actorPseudonym,
      reasonPrefix: `operator: ${reason} | `.slice(0, 160),
    },
  );
  logger.info(c, "guardrail_evaluation", {
    project: ctx.projectPseudonym,
    experiment: record.id,
    decision: evaluation.decision.decision,
    stopped: evaluation.stopped,
  });
  return c.json(evaluation);
});

/**
 * POST /v1/chat/completions — the Stage 2+ inference pipeline.
 *
 * Pipeline (TRD §6): request id -> header hardening -> authentication ->
 * body limits -> strict schema validation -> policy resolution
 * (canonical D1 -> matching KV read-through -> compiled default) -> deterministic
 * feature extraction -> daily request budget -> experiment cohort
 * (Stage 4, ADR-0010 D2: auto-mode requests only; control forces the
 * literal `static:baseline`, treatment runs the accepted treatment
 * policy normally) -> route resolution:
 *
 *   - kill switch / `static:baseline` / concrete alias: the Stage-1
 *     static path (no fallback, no escalation — explicit control is a
 *     hard guarantee);
 *   - `auto:*` modes: hard filters, mode scoring (Intelligence / Balance
 *     / Cost), optional validated session affinity, then a bounded
 *     fallback plan over classified retryable upstream failures — all
 *     strictly BEFORE response commit.
 *
 * Non-streaming structured-output requests are buffered (bounded) and
 * validated deterministically; invalid completions escalate once to a
 * strictly stronger eligible route. Once a response commits — streaming
 * or not — no model switch happens. Every decision is explainable via
 * safe `x-router-*` headers and metadata-only telemetry; enrolled
 * requests persist a bounded metadata observation asynchronously.
 */
import { Hono } from "hono";
import { ChatCompletionRequestSchema, STATIC_BASELINE_SELECTOR } from "@ai-smart-router/shared";
import { authMiddleware, forbiddenHeadersMiddleware } from "../../auth/middleware";
import { staticCatalog } from "../../catalog/catalog";
import { RouterError } from "../../errors";
import { validateRouterEnv } from "../../env";
import { dayUtc, storesFor } from "../../db/repositories";
import { logger, requestId } from "../../logger";
import type { AppContext } from "../../middleware";
import { REQUEST_STARTED_AT_VAR, safeWaitUntil } from "../../middleware";
import { resolveRoute } from "../../policy/static";
import { resolvePolicy } from "../../policy/loader";
import { candidateForAlias, eligibleCandidates, fallbackPlan, planForMode, type Candidate, type EngineInput } from "../../routing/engine";
import { complexityBand, extractFeatures } from "../../routing/features";
import { applyJevEvidence, evaluateJev } from "../../routing/jev";
import {
  applyDecisionModel,
  evaluateDecisionModel,
} from "../../routing/decision-model";
import {
  operatorPinFor,
  resolveTaskRoutes,
} from "../../routing/task-routes";
import { modeForSelector, type Mode, type PolicyDocument } from "../../routing/policy";
import { buildForwardBody, hasToolSurface } from "../../routing/forward";
import { decideCacheEligibility, deriveCacheKey, withCacheKey, type CacheDecision } from "../../cache/eligibility";
import { affinityKey, decodeAffinity, writeAffinity } from "../../affinity/affinity";
import {
  MAX_VALIDATION_BUFFER_BYTES,
  validateStructuredCompletion,
} from "../../validators/structured";
import { isRetryableUpstreamFailure, UpstreamCallError, type UpstreamCacheControl } from "../../providers/types";
import {
  laneUpstreamModel,
  providerAdapterForLane,
  selectProviderLane,
  type ProviderLane,
} from "../../providers/lane";
import {
  observeStreamEnd,
  providerTelemetryFromJson,
  type ProviderTelemetry,
  type StreamObservation,
} from "../../providers/observe";
import { createTelemetry } from "../../telemetry/telemetry";
import { canonicalJson } from "../../util/canonical";
import { isApplicationJson, readBodyCapped } from "../../util/body";
import { routerHeaders } from "./headers";
import { enqueueEligibleShadow } from "../../shadow/producer";
import { conservativeShadowCostMicrousd } from "../../shadow/producer";
import { resolveRequestExperiment, type ExperimentRequestContext } from "../../experiments/assign";
import { D1ExperimentStore } from "../../experiments/store";
import { D1PolicyAdminStore } from "../../admin/store";
import { D1AdaptiveStore } from "../../adaptive/store";
import { resolveAdaptiveOverlay, type AdaptiveOverlay } from "../../adaptive/runtime";
import { segmentPseudonym } from "../../adaptive/segments";
import {
  buildCostLedger,
  ledgerTotalMicrousd,
  serializeCostLedger,
  usdToMicrousd,
} from "../../adaptive/cost";
import { adaptiveHeaderValue } from "@ai-smart-router/shared";
import { scopeModelPool } from "../../catalog/pools";
import { resolveProviderRouting } from "../../provider-routing/loader";
import { resolveRoutingProfile } from "../../routing/profiles";

export const chat = new Hono<AppContext>();

chat.use("*", forbiddenHeadersMiddleware());
chat.use("*", authMiddleware());

interface AutoPlanInput {
  requestedModel: string;
  allowlist: ReadonlySet<string>;
  projectDefaultAlias: string;
  policy: PolicyDocument;
}

/**
 * Resolve an `auto:*` request to an ordered candidate plan. When no
 * candidate passes the hard filters, the static baseline is used if it
 * is itself eligible for the request limits; otherwise the original
 * fail-closed error propagates (TRD §7 safe defaults).
 */
function resolveAutoPlan(
  engineInput: EngineInput,
  mode: Mode,
  input: AutoPlanInput,
): { plan: Candidate[]; reason: string } {
  try {
    return {
      plan: fallbackPlan(
        planForMode(engineInput, mode).plan,
        input.policy.fallbackMaxAttempts,
        engineInput.features.maxCostMicrousd,
      ),
      reason: "mode_scored",
    };
  } catch (err) {
    if (!(err instanceof RouterError)) throw err;
    const route = resolveRoute({
      requestedModel: input.requestedModel,
      killSwitch: false,
      allowlist: input.allowlist,
      projectDefaultAlias: input.projectDefaultAlias,
      catalog: staticCatalog,
    });
    const vetted = candidateForAlias(engineInput, route.alias);
    if (vetted === null) {
      throw err;
    }
    return {
      plan: [vetted],
      reason: "no_eligible_static_baseline",
    };
  }
}

/**
 * Strongest not-yet-tried eligible candidate strictly above the current
 * quality — the deterministic escalation target (ADR-0008 D8).
 */
function strongerCandidate(
  current: Candidate,
  eligible: readonly Candidate[],
  tried: ReadonlySet<string>,
): Candidate | null {
  const stronger = eligible
    .filter((candidate) => candidate.quality > current.quality && !tried.has(candidate.alias))
    .sort((a, b) =>
      b.quality !== a.quality
        ? b.quality - a.quality
        : a.latencyMs !== b.latencyMs
          ? a.latencyMs - b.latencyMs
          : a.alias < b.alias
            ? -1
            : 1,
    );
  return stronger[0] ?? null;
}

function strongestCandidate(eligible: readonly Candidate[]): Candidate | null {
  const sorted = [...eligible].sort((a, b) =>
    b.quality !== a.quality
      ? b.quality - a.quality
      : a.latencyMs !== b.latencyMs
        ? a.latencyMs - b.latencyMs
        : a.alias < b.alias
          ? -1
          : 1,
  );
  return sorted[0] ?? null;
}

type BoundedReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" };

/** Whole decimal byte counts only: "100", not "100abc" or "1e3". */
const DECIMAL_RE = /^[0-9]+$/;

/**
 * Consume an upstream body directly for pre-commit validation.
 *
 * Cloning would tee the stream: cancelling one over-cap branch can wait
 * forever for the unread peer, while retaining the full response in memory.
 * A structured response is not committed until validation succeeds, so the
 * safe contract is to consume this sole branch and fail closed on overflow.
 */
async function readUpstreamTextBounded(res: Response): Promise<BoundedReadResult> {
  const body = res.body;
  if (body === null) return { ok: true, text: "" };
  const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null && DECIMAL_RE.test(contentLength)) {
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared > MAX_VALIDATION_BUFFER_BYTES) {
      await reader.cancel("structured response exceeds validation limit").catch(() => undefined);
      reader.releaseLock();
      return { ok: false, reason: "too_large" };
    }
  }

  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_VALIDATION_BUFFER_BYTES) {
        await reader.cancel("structured response exceeds validation limit").catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      text += decoder.decode(value, { stream: true });
    }
    return { ok: true, text: text + decoder.decode() };
  } finally {
    reader.releaseLock();
  }
}

/** Map an uncommitted response-body failure into the provider retry contract. */
function bufferedBodyFailure(err: unknown): UpstreamCallError {
  const timedOut =
    err instanceof Error &&
    /router_upstream_timeout:(first_byte|idle|total)/.test(err.message);
  return new UpstreamCallError(
    timedOut ? "router_upstream_timeout" : "router_upstream_failure",
    timedOut
      ? "upstream response body timed out before commit"
      : "upstream response body failed before commit",
    { retryable: true },
  );
}

chat.post("/completions", async (c) => {
  const startedAt = c.get(REQUEST_STARTED_AT_VAR);
  const validation = validateRouterEnv(c.env);
  if (!validation.ok) {
    throw new RouterError("router_config_error", "router environment misconfigured");
  }
  const cfg = validation.config;

  const contentType = c.req.header("content-type") ?? "";
  if (!isApplicationJson(contentType)) {
    throw new RouterError("router_validation_failed", "content-type must be application/json");
  }

  const rawBody = await readBodyCapped(c.req.raw, cfg.maxBodyBytes);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    throw new RouterError("router_validation_failed", "request body is not valid JSON");
  }

  const parsed = ChatCompletionRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new RouterError(
      "router_validation_failed",
      "request body failed schema validation",
      parsed.error.issues.flatMap((issue) => {
        const basePath = issue.path.map(String).join(".");
        const keys = (issue as { keys?: unknown }).keys;
        if (Array.isArray(keys) && keys.length > 0) {
          // Surface which keys failed (e.g. unrecognized_keys) so agents
          // can fix the boundary without replaying opaque 400s.
          return keys.map((key) => ({
            path: basePath ? `${basePath}.${String(key)}` : String(key),
            code: issue.code,
          }));
        }
        if (basePath.length > 0) {
          return [{ path: basePath, code: issue.code }];
        }
        return [{ path: "(root)", code: issue.code }];
      }),
    );
  }
  const request = parsed.data;
  const auth = c.get("auth");
  if (auth === undefined) {
    throw new RouterError("router_internal_error", "authentication context missing");
  }

  const stores = storesFor(c.env);
  const now = Date.now();

  // Project-owned OpenRouter endpoint policy. Missing/corrupt/unavailable
  // configuration degrades to the documented balanced default.
  const resolvedProviderRouting = await resolveProviderRouting(c.env, auth.project.id);
  if (resolvedProviderRouting.snapshotWrite !== undefined) {
    safeWaitUntil(c, resolvedProviderRouting.snapshotWrite.catch(() => undefined));
  }
  const providerRouting = resolvedProviderRouting.config;

  // Policy resolution: canonical D1 -> matching KV read-through -> compiled default.
  const resolvedPolicy = await resolvePolicy({
    kv: c.env.CACHE,
    policies: stores.policies,
    projectId: auth.project.id,
  });
  if (resolvedPolicy.snapshotWrite !== undefined) {
    safeWaitUntil(c, resolvedPolicy.snapshotWrite);
  }
  const basePolicy = resolvedPolicy.policy;

  const requestsToday = await stores.usage.incrementRequests(auth.project.id, dayUtc(now));
  if (auth.project.dailyRequestLimit > 0 && requestsToday > auth.project.dailyRequestLimit) {
    throw new RouterError("router_budget_exceeded", "project daily request budget exceeded");
  }

  const poolResolution = await resolveRoutingProfile({
    db: c.env.DB,
    projectId: auth.project.id,
    callerProfile: request.router?.profile,
  });
  // Caller-selected profiles must exist: silent rerouting would be
  // indistinguishable from a typo (ADR-0031).
  if (poolResolution.unknownCallerProfile) {
    throw new RouterError("router_validation_failed", "unknown routing profile");
  }
  const profile = poolResolution.profile;
  // Explicit caller pool wins over the profile's pool; the profile pool
  // wins over the project default. Otherwise behavior is unchanged.
  const pool = request.router?.pool ?? profile?.modelPool ?? auth.project.defaultPool;
  const { allowlist, baseline: projectDefaultAlias } = scopeModelPool(pool, auth.project.allowedModels, auth.project.defaultMode);
  if (allowlist.size === 0) throw new RouterError("router_policy_denied", "no permitted models in the selected pool");
  const mode = modeForSelector(request.model, request.router?.mode);
  const modeSelector = mode === null ? request.model : `auto:${mode}`;

  // ---- Experiment cohort (Stage 4, ADR-0010 D2) --------------------------
  // Only auto-mode requests enroll. Missing key, invalid experiment, kill
  // switch, high risk, and tool/side-effect requests are NOT enrolled
  // (header `none`, Stage-2 routing unchanged); a session-scoped
  // experiment without a session id falls to control. Resolution failure
  // of any kind degrades to "no experiment" — it can never widen
  // eligibility or delay the response materially.
  const reqId = requestId(c);
  const baseFeatures = extractFeatures({
    request,
    policy: basePolicy,
    routerTotalTimeoutMs: cfg.totalTimeoutMs,
  });
  let experimentCtx: ExperimentRequestContext | null = null;
  if (mode !== null) {
    experimentCtx = await resolveRequestExperiment({
      experiments: new D1ExperimentStore(c.env.DB),
      policyAdmin: new D1PolicyAdminStore(c.env.DB),
      projectId: auth.project.id,
      pool,
      modeSelector,
      killSwitch: cfg.killSwitch,
      highRisk: baseFeatures.riskClass === "high",
      tools: baseFeatures.tools,
      // Cohort identity must not use the caller-controllable x-request-id.
      requestNonce: crypto.randomUUID(),
      sessionId: request.router?.session_id,
      principalId: auth.keyId,
      derivationKey: c.env.ROUTER_DERIVATION_KEY,
    }).catch(() => null);
  }
  const enrolledCohort = experimentCtx?.cohort ?? null;

  // Treatment runs the accepted treatment policy (features re-derived so
  // its hard filters govern); control keeps the accepted policy for
  // headers/metadata but routes on the static path.
  const policy: PolicyDocument =
    enrolledCohort === "treatment" && experimentCtx !== null
      ? experimentCtx.treatmentPolicy
      : basePolicy;
  const localFeatures =
    policy === basePolicy
      ? baseFeatures
      : extractFeatures({ request, policy, routerTotalTimeoutMs: cfg.totalTimeoutMs });
  const jev = await evaluateJev({
    env: c.env,
    projectId: auth.project.id,
    request,
    features: localFeatures,
    automatic: mode !== null && enrolledCohort === null,
    killSwitch: cfg.killSwitch,
    privacyRestricted: providerRouting.zdr || providerRouting.dataCollection === "deny",
    remainingMs: localFeatures.deadlineMs - (Date.now() - startedAt),
    signal: c.req.raw.signal,
  });
  const jevFeatures = applyJevEvidence(localFeatures, jev);
  if (jev.status !== "skipped") {
    logger.info(c, "router_jev_evaluation", {
      ...jev,
      complexityBefore: localFeatures.complexityScore,
      complexityAfter: jevFeatures.complexityScore,
      // Cloudflare bills Jev separately; unknown cost must never appear as zero.
      costMicrousd: null,
      costSource: "cloudflare-unified-billing",
    });
  }

  // ---- Decision-model classification (ADR-0029) --------------------------
  // Unannotated auto traffic only; explicit caller task metadata stays
  // authoritative. Bounded, gated (env + project), and subordinate: the
  // suggestion re-passes every hard filter before it can lead the plan.
  const decision = await evaluateDecisionModel({
    env: c.env,
    projectId: auth.project.id,
    request,
    automatic: mode !== null && enrolledCohort === null,
    killSwitch: cfg.killSwitch,
    privacyRestricted: providerRouting.zdr || providerRouting.dataCollection === "deny",
    callerTaskDeclared: request.router?.task !== undefined,
    allowedAliases: [...allowlist],
    aliasNames: Object.fromEntries(
      staticCatalog.enabledEntries().map((entry) => [entry.alias, entry.displayName]),
    ),
    remainingMs: localFeatures.deadlineMs - (Date.now() - startedAt),
    signal: c.req.raw.signal,
  });
  const features = applyDecisionModel(jevFeatures, decision);
  if (decision.status !== "skipped") {
    logger.info(c, "router_decision_model", {
      ...decision,
      // The decision call is the router's own cheap lane; unknown cost
      // stays null until decision-call billing reconciliation exists.
      costMicrousd: null,
    });
  }
  const totalTimeoutMs = features.deadlineMs;

  // ---- Adaptive overlay (Stage 5, ADR-0011 D9) ---------------------------
  // Only `auto:*` requests, never the kill switch, never while a Stage-4
  // experiment enrolls this request (no overlapping cohorts). Every
  // degradation path (D1 failure, disabled config, no deployment) leaves
  // ordinary Stage-2 routing unchanged.
  let overlay: AdaptiveOverlay = { active: false };
  // Jev has separately billed, currently unreconciled cost. Exclude those
  // requests from adaptive learning so cost-per-outcome cannot be understated.
  if (mode !== null && jev.status === "skipped" &&
      !cfg.killSwitch && enrolledCohort === null) {
    overlay = await resolveAdaptiveOverlay({
      store: new D1AdaptiveStore(c.env.DB),
      derivationKey: c.env.ROUTER_DERIVATION_KEY,
      projectId: auth.project.id,
      pool,
      policyVersion: basePolicy.version,
      policyHash: resolvedPolicy.docHash,
      policyAuthoritative: resolvedPolicy.authorityHealthy && resolvedPolicy.source !== "default",
      // Server-owned nonce: caller request/session ids can never steer
      // holdout or exploration (ADR-0011 D7).
      nonce: crypto.randomUUID(),
      features,
      mode,
      liveLearningAllowed: cfg.liveLearningEnabled,
    }).catch(() => ({ active: false }));
  }
  const overlayServingStatic =
    overlay.active && (overlay.cohort === "holdout" || overlay.cohort === "safe");

  /** Persist bounded metadata for every enrolled terminal outcome. */
  const persistObservation = (
    success: boolean,
    alias: string,
    expectedCostUsd: number,
    errorCode: string | undefined,
  ): void => {
    if (experimentCtx === null) return;
    const write = new D1ExperimentStore(c.env.DB)
      .insertObservation({
        experimentId: experimentCtx.experiment.id,
        requestId: reqId,
        projectId: auth.project.id,
        pool,
        cohort: experimentCtx.cohort,
        policyVersion: policy.version,
        modelAlias: alias,
        taskClass: features.taskClass,
        success,
        errorCode: errorCode ?? null,
        durationMs: Date.now() - startedAt,
        estimatedMicrousd: Math.max(0, Math.ceil(expectedCostUsd * 1_000_000)),
        createdAt: Date.now(),
      })
      .catch(() => {
        logger.warn(c, "experiment_observation_failed", {
          project: auth.project.pseudonym,
          cohort: experimentCtx?.cohort,
        });
      });
    safeWaitUntil(c, write);
  };

  // Expected micro-USD of every upstream attempt, in order (ledger input).
  const attemptCosts: number[] = [];
  const attemptTimeline: Array<{
    alias: string;
    upstreamModel: string;
    status: number | null;
    errorCode?: string;
    durationMs: number;
    lane?: string;
  }> = [];

  /**
   * Persist the sampled adaptive observation after response settlement
   * (ADR-0011 D9): cohort, segment, served alias, terminal status, and
   * the full micro-USD ledger. Idempotent per (project, request); any
   * persistence failure is observed metadata-only and never changes the
   * response.
   */
  const persistAdaptiveObservation = (
    success: boolean,
    alias: string,
    errorCode: string | undefined,
    shadowEnqueue?: Promise<string>,
  ): void => {
    if (!overlay.active) return;
    const write = (async () => {
      const shadowStatus =
        shadowEnqueue === undefined ? "disabled" : await shadowEnqueue.catch(() => "producer_error");
      let shadowAllocMicrousd = 0;
      const shadowTarget = auth.project.shadow.enabled ? auth.project.shadow.targetAlias : null;
      if (shadowStatus === "enqueued" && shadowTarget !== null && shadowTarget !== alias) {
        const shadowCandidate = candidateForAlias(engineInput, shadowTarget);
        if (shadowCandidate !== null) {
          shadowAllocMicrousd = conservativeShadowCostMicrousd(
            { request, engineInput },
            shadowCandidate,
          );
        }
      }
      const ledger = buildCostLedger({
        primaryMicrousd: attemptCosts[0] ?? 0,
        retriesFallbacksMicrousd: attemptCosts.slice(1).reduce((sum, value) => sum + value, 0),
        shadowAllocMicrousd,
      });
      const observation = {
        projectId: auth.project.id,
        pool,
        requestId: reqId,
        runId: overlay.deployment.runId,
        deploymentId: overlay.deployment.id,
        segmentKey: overlay.segmentKey,
        cohort: overlay.cohort,
        policyVersion: policy.version,
        modelAlias: alias,
        taskClass: features.taskClass,
        success,
        errorCode: errorCode ?? null,
        durationMs: Date.now() - startedAt,
        totalMicrousd: ledgerTotalMicrousd(ledger),
        costComponentsText: serializeCostLedger(ledger),
        createdAt: Date.now(),
      };
      const adaptiveStore = new D1AdaptiveStore(c.env.DB);
      if (pool === "all") {
        await adaptiveStore.insertObservation({ ...observation, pool });
      } else if ("deploymentId" in overlay.deployment && overlay.deployment.pool === pool) {
        await adaptiveStore.insertPoolObservation({
          ...observation, pool,
          deploymentId: overlay.deployment.deploymentId,
          servingDeploymentId: overlay.deployment.id,
        });
      }
    })().catch(() => {
        logger.warn(c, "adaptive_observation_failed", {
          project: auth.project.pseudonym,
          cohort: overlay.active ? overlay.cohort : undefined,
        });
      });
    safeWaitUntil(c, write);
  };

  // ---- Route resolution -------------------------------------------------
  const engineInput: EngineInput = { catalog: staticCatalog, policy, allowlist, features };
  const eligible: readonly Candidate[] = eligibleCandidates(engineInput);

  let plan: Candidate[];
  let reason: string;
  let autoMode = false;
  /** ADR-0029: an operator pin or accepted decision suggestion leads the plan. */
  let taskPinned = false;

  if (mode === null || cfg.killSwitch || enrolledCohort === "control" || overlayServingStatic) {
    // Static path: kill switch, static:baseline, a concrete catalog
    // alias, the experiment CONTROL arm (which forces the literal
    // `static:baseline` selector through the same filters), or the
    // adaptive holdout/safe cohorts (same literal static arm,
    // ADR-0011 D9). Explicit control routes never fall back or escalate
    // (ADR-0008 D5/D8).
    const route = resolveRoute({
      requestedModel:
        enrolledCohort === "control" || overlayServingStatic
          ? STATIC_BASELINE_SELECTOR
          : request.model,
      killSwitch: cfg.killSwitch,
      allowlist,
      projectDefaultAlias,
      catalog: staticCatalog,
    });
    // Catalog output ceiling: the selected route caps what a single
    // request may ask the provider to generate (PRD §12 token ceiling).
    const capExceeded = request.max_tokens !== undefined &&
      request.max_tokens > route.entry.capabilities.maxOutputTokens
      ? "max_tokens"
      : request.max_completion_tokens !== undefined &&
          request.max_completion_tokens > route.entry.capabilities.maxOutputTokens
        ? "max_completion_tokens"
        : null;
    if (capExceeded !== null) {
      persistObservation(false, route.alias, 0, "router_validation_failed");
      persistAdaptiveObservation(false, route.alias, "router_validation_failed");
      throw new RouterError(
        "router_validation_failed",
        "requested output tokens exceed the selected model limit",
        [{ path: capExceeded, code: "too_large" }],
      );
    }
    const vetted = candidateForAlias(engineInput, route.alias);
    if (vetted === null) {
      persistObservation(false, route.alias, 0, "router_policy_denied");
      persistAdaptiveObservation(false, route.alias, "router_policy_denied");
      throw new RouterError(
        "router_policy_denied",
        "selected static route does not satisfy current policy constraints",
      );
    }
    plan = [vetted];
    reason = route.reason;
  } else if (overlay.active && overlay.alias !== null) {
    // Adaptive learned/explore cohort (ADR-0011 D9): the learned candidate
    // leads, followed by ONLY the existing bounded Stage-2 fallbacks. The
    // candidate must pass every hard filter again right now; if it cannot,
    // the request demotes to the literal safe static route.
    autoMode = true;
    const learned = candidateForAlias(engineInput, overlay.alias);
    if (learned === null) {
      const route = resolveRoute({
        requestedModel: STATIC_BASELINE_SELECTOR,
        killSwitch: false,
        allowlist,
        projectDefaultAlias,
        catalog: staticCatalog,
      });
      const vetted = candidateForAlias(engineInput, route.alias);
      if (vetted === null) {
        persistObservation(false, route.alias, 0, "router_policy_denied");
        persistAdaptiveObservation(false, route.alias, "router_policy_denied");
        throw new RouterError(
          "router_policy_denied",
          "selected static route does not satisfy current policy constraints",
        );
      }
      overlay = {
        ...overlay,
        cohort: "safe",
        reason: "ineligible_candidate",
        alias: null,
        explorationAlias: null,
      };
      plan = [vetted];
      reason = route.reason;
    } else {
      const resolved = resolveAutoPlan(engineInput, mode, {
        requestedModel: request.model,
        allowlist,
        projectDefaultAlias,
        policy,
      });
      plan = fallbackPlan(
        [learned, ...resolved.plan.filter((candidate) => candidate.alias !== learned.alias)],
        policy.fallbackMaxAttempts,
        features.maxCostMicrousd,
      );
      reason = overlay.cohort === "explore" ? "adaptive_explore" : "adaptive_learned";
    }
  } else {
    autoMode = true;
    const resolved = resolveAutoPlan(engineInput, mode, {
      requestedModel: request.model,
      allowlist,
      projectDefaultAlias,
      policy,
    });
    plan = resolved.plan;
    reason = resolved.reason;

    // ---- Operator task-route pins + decision-model preference ----------
    // ADR-0029. The pin never widens permissions: candidateForAlias
    // re-runs every hard filter, and an ineligible pin is silently
    // dropped in favor of the scored plan. An operator pin outranks the
    // decision-model suggestion; both outrank plain score order.
    const routes = await resolveTaskRoutes(c.env.DB, auth.project.id);
    const operatorPin = operatorPinFor(routes, features.taskClass, features.taskSubtype);
    const operatorCandidate =
      operatorPin === null ? null : candidateForAlias(engineInput, operatorPin);
    const decisionCandidate =
      operatorCandidate === null &&
      decision.status === "accepted" &&
      decision.preferredAlias != null
        ? candidateForAlias(engineInput, decision.preferredAlias)
        : null;
    const pinned = operatorCandidate ?? decisionCandidate;
    if (pinned !== null) {
      plan = [pinned, ...plan.filter((candidate) => candidate.alias !== pinned.alias)];
      reason = operatorCandidate !== null ? "task_route_pinned" : "decision_model_preferred";
      taskPinned = true;
    }
  }

  if (
    autoMode &&
    !overlay.active &&
    !taskPinned &&
    request.stream === true &&
    request.response_format !== undefined
  ) {
    const strongest = strongestCandidate(eligible);
    if (strongest !== null) {
      plan = [strongest, ...plan.filter((candidate) => candidate.alias !== strongest.alias)];
    }
  }

  // ---- Session affinity (auto modes only, ADR-0008 D6) -------------------
  // Skipped while the adaptive overlay serves (ADR-0011 D9) or while a
  // task-route pin leads the plan (ADR-0029): reuse must never reorder
  // an explicit operator route. It resumes unchanged otherwise.
  let affinityState: "hit" | "miss" | "ignored" | "off" = "off";
  let affinityKVKey: string | null = null;
  const sessionId = request.router?.session_id;
  if (autoMode && sessionId !== undefined && !overlay.active && !taskPinned) {
    if (!cfg.derivationKeyPresent || c.env.ROUTER_DERIVATION_KEY === undefined) {
      affinityState = "off";
    } else {
      affinityKVKey = await affinityKey({
        derivationKey: c.env.ROUTER_DERIVATION_KEY,
        projectId: auth.project.id,
        environment: auth.project.environment,
        sessionId,
        endpoint: "chat",
        mode: pool === "all" ? modeSelector : `${modeSelector}:pool:${pool}`,
        policyVersion: policy.version,
      });
      const raw = await c.env.CACHE.get(affinityKVKey).catch(() => null);
      const stored = decodeAffinity(raw, now);
      const reused = stored === null ? null : candidateForAlias(engineInput, stored.alias);
      // A harder follow-up may require a stronger primary than the stored
      // route. Retain affinity only when it meets today's selected quality.
      if (reused !== null && plan[0] !== undefined && reused.quality >= plan[0].quality) {
        plan = [reused, ...plan.filter((candidate) => candidate.alias !== reused.alias)];
        reason = "affinity_reuse";
        affinityState = "hit";
      } else {
        affinityState = stored === null ? "miss" : "ignored";
      }
    }
  } else if (autoMode && sessionId !== undefined && taskPinned) {
    // The pin is the operator's explicit route for this task; sessions
    // stay pinned rather than silently unpinned by past routes.
    affinityState = "ignored";
  }

  // ---- Cache eligibility (ADR-0008 D7) -----------------------------------
  let cacheDecision: CacheDecision = decideCacheEligibility({
    features,
    policy,
    callerCache: request.router?.cache,
  });
  // Exact-response caching requires an HMAC derivation key. Without the
  // secret, force skip so no provider/default key path can cache with
  // unknown key composition (ADR-0008 D7 security hardening).
  if (cacheDecision.control.mode === "cache" && (!cfg.derivationKeyPresent || c.env.ROUTER_DERIVATION_KEY === undefined)) {
    cacheDecision = { status: "skip", control: { mode: "skip" } };
  }

  // ---- Bounded attempt loop (fallback + escalation, pre-commit) ----------
  const maxAttempts = plan.length; // already capped by fallbackPlan
  const maxEscalations = autoMode ? policy.validatorEscalationMax : 0;
  // +1 reserves room for one OpenRouter fail-safe twin when a direct
  // lane rejects a single-candidate (explicit model) request. Without
  // it, plan.length === 1 exhausted the cap before the twin could run
  // (ADR-0028/0041 splice contract).
  const totalCallsCap = maxAttempts + maxEscalations + 1;
  const tried = new Set<string>();
  /**
   * Each queue entry is one candidate attempt. A direct-lane failure
   * splices the SAME alias back with its OpenRouter fail-safe lane
   * (ADR-0028); every upstream call — including the twin — counts
   * against the bounded attempt cap.
   */
  const queue: Array<{ candidate: Candidate; forcedLane?: ProviderLane }> = [
    ...plan,
  ].map((candidate) => ({ candidate }));

  const telemetry = createTelemetry(c.env);

  let attempts = 0;
  let fallbackFailures = 0;
  let escalations = 0;
  let chosen: Candidate | null = null;
  let upstream: Response | null = null;
  let bufferedText: string | null = null;
  let chosenAttemptStartedAt: number | null = null;
  let chosenHeadersAt: number | null = null;
  let chosenLane: ProviderLane = "openrouter";
  let chosenUpstreamModel: string | null = null;

  const baseMetrics = {
    requestId: reqId,
    projectId: auth.project.id,
    projectPseudonym: auth.project.pseudonym,
    keyId: auth.keyId,
    modelAlias: "",
    reason: "",
    policyVersion: policy.version,
    stream: request.stream === true,
    estimatedMicrousd: 0,
    fallbackCount: 0,
    cacheStatus: cacheDecision.status,
    mode: mode ?? "static",
    pool,
    taskClass: features.taskClass,
    riskClass: features.riskClass,
    complexityScore: features.complexityScore,
    taskSubtype: features.taskSubtype,
    classifierSource: features.classifierSource,
    classifierConfidence: features.classifierConfidence,
    policySource: resolvedPolicy.source,
    affinity: affinityState,
    providerRoutingMode: providerRouting.mode,
    ...(profile === null ? {} : { routingProfile: profile.id }),
    ...(enrolledCohort === null || experimentCtx === null
      ? {}
      : { experiment: experimentCtx.experiment.id, cohort: enrolledCohort }),
    ...(overlay.active
      ? { adaptiveRun: overlay.deployment.runId, adaptiveCohort: overlay.cohort }
      : {}),
  };

  let qi = 0;
  while (qi < queue.length && attempts < totalCallsCap) {
    const item = queue[qi];
    const candidate = item.candidate;
    // Lane selection is deterministic per (entry, env presence,
    // features); a spliced fail-safe twin carries its forced lane.
    const lane: ProviderLane = item.forcedLane ?? selectProviderLane({
      entry: candidate.entry,
      openaiKeyPresent: cfg.openaiKeyPresent,
      anthropicKeyPresent: cfg.anthropicKeyPresent,
      zaiKeyPresent: cfg.zaiKeyPresent,
      mistralKeyPresent: cfg.mistralKeyPresent,
      directLanesEnabled: cfg.directLanesEnabled,
      structuredOutput: features.structuredOutput,
      strictTools: request.tools?.some((tool) => tool.function.strict === true) ?? false,
      toolSurface: hasToolSurface(request),
      privacyRestricted: providerRouting.zdr || providerRouting.dataCollection === "deny",
      providerPool: profile?.providerPool,
    });
    const laneUpstream = laneUpstreamModel(candidate.entry.provider, lane) ?? candidate.entry.provider.upstreamModel;
    const adapter = providerAdapterForLane(c.env, lane);
    const attemptStartedAt = Date.now();
    tried.add(candidate.alias);
    attempts += 1;
    attemptCosts.push(usdToMicrousd(candidate.expectedCostUsd));

    // Cache control is route-dependent: derive the custom key per
    // candidate so a fallback hit can never reuse another route's
    // cache entry (the key includes the concrete route alias — and
    // the lane-specific body keeps lanes from sharing entries).
    if (cacheDecision.control.mode === "cache") {
      const canonicalRequest = canonicalJson(
        buildForwardBody(request, candidate.entry.provider, providerRouting, lane),
      );
      cacheDecision = withCacheKey(
        cacheDecision,
        cfg.derivationKeyPresent && c.env.ROUTER_DERIVATION_KEY !== undefined
          ? await deriveCacheKey({
              derivationKey: c.env.ROUTER_DERIVATION_KEY,
              projectId: auth.project.id,
              environment: auth.project.environment,
              endpoint: "chat",
              routeAlias: candidate.alias,
              canonicalRequest,
              policy,
            })
          : undefined,
      );
    }
    const cacheControl: UpstreamCacheControl | undefined = cacheDecision.control;

    let res: Response;
    try {
      const remainingBudgetMs = totalTimeoutMs - (Date.now() - startedAt);
      if (remainingBudgetMs <= 0) {
        throw new RouterError("router_upstream_timeout", "request deadline exceeded before upstream attempt");
      }
      res = await adapter.chat(
        {
          upstreamModel: laneUpstream,
          body: JSON.stringify(buildForwardBody(request, candidate.entry.provider, providerRouting, lane)),
          stream: request.stream === true,
          maxOutputTokensDefault: candidate.entry.capabilities.maxOutputTokens,
          cacheControl,
        },
        {
          totalTimeoutMs: remainingBudgetMs,
          firstByteTimeoutMs: Math.min(cfg.firstByteTimeoutMs, remainingBudgetMs),
          idleTimeoutMs: Math.min(cfg.idleTimeoutMs, remainingBudgetMs),
        },
      );
    } catch (err) {
      const code = err instanceof RouterError ? err.code : "router_internal_error";
      attemptTimeline.push({
        alias: candidate.alias,
        upstreamModel: laneUpstream,
        status: err instanceof UpstreamCallError ? err.upstreamStatus : null,
        errorCode: code,
        durationMs: Date.now() - attemptStartedAt,
        lane,
      });
      if (
        (isRetryableUpstreamFailure(err) || lane !== "openrouter") &&
        attempts < totalCallsCap
      ) {
        // A direct-lane failure retries the SAME alias on the OpenRouter
        // fail-safe lane before advancing to the next candidate — the
        // model choice stays intact and the provider becomes the lever.
        // Splice BEFORE checking queue length: a single-candidate plan
        // has nothing after qi until the twin is inserted (ADR-0041).
        if (lane !== "openrouter") {
          queue.splice(qi + 1, 0, { candidate, forcedLane: "openrouter" });
        }
        if (qi + 1 < queue.length && attempts < totalCallsCap) {
          fallbackFailures += 1;
          reason = "fallback_used";
          qi += 1;
          continue;
        }
      }
      safeWaitUntil(c, telemetry.recordRequest({
        ...baseMetrics,
        modelAlias: candidate.alias,
        reason,
        status: err instanceof RouterError ? err.status : 500,
        upstreamStatus: err instanceof UpstreamCallError ? err.upstreamStatus : null,
        durationMs: Date.now() - startedAt,
        estimatedMicrousd: attemptCosts.reduce((sum, value) => sum + value, 0),
        errorCode: code,
        attempts,
        escalations,
        providerLane: lane,
        upstreamModel: laneUpstream,
        attemptTimeline,
      }).catch(() => undefined));
      persistObservation(false, candidate.alias, candidate.expectedCostUsd, code);
      persistAdaptiveObservation(false, candidate.alias, code);
      if (err instanceof RouterError) throw err;
      throw new RouterError("router_internal_error", "internal error");
    }

    const currentAttempt = {
      alias: candidate.alias,
      upstreamModel: laneUpstream,
      status: res.status,
      durationMs: Date.now() - attemptStartedAt,
      lane,
    };
    attemptTimeline.push(currentAttempt);

    // Deterministic structured-output validation (non-streaming,
    // bounded). Streaming must choose safely up front — never here.
    if (request.response_format !== undefined && request.stream !== true) {
      let bounded: BoundedReadResult;
      try {
        bounded = await readUpstreamTextBounded(res);
      } catch (err) {
        const failure = bufferedBodyFailure(err);
        if (qi + 1 < queue.length && attempts < totalCallsCap) {
          fallbackFailures += 1;
          reason = "fallback_used";
          qi += 1;
          continue;
        }
        safeWaitUntil(c, telemetry.recordRequest({
          ...baseMetrics,
          modelAlias: candidate.alias,
          reason,
          status: failure.status,
          upstreamStatus: null,
          durationMs: Date.now() - startedAt,
          estimatedMicrousd: attemptCosts.reduce((sum, value) => sum + value, 0),
          errorCode: failure.code,
          attempts,
          escalations,
          upstreamModel: candidate.entry.provider.upstreamModel,
          attemptTimeline,
        }).catch(() => undefined));
        persistObservation(false, candidate.alias, candidate.expectedCostUsd, failure.code);
        persistAdaptiveObservation(false, candidate.alias, failure.code);
        throw failure;
      }
      if (bounded.ok) {
        const outcome = validateStructuredCompletion(bounded.text, request.response_format);
        if (outcome.ok) {
          chosen = candidate;
          upstream = res;
          bufferedText = bounded.text;
          chosenAttemptStartedAt = attemptStartedAt;
          chosenHeadersAt = attemptStartedAt + currentAttempt.durationMs;
          chosenLane = lane;
          chosenUpstreamModel = laneUpstream;
          break;
        }
      }

      Object.assign(currentAttempt, { errorCode: "router_structured_output_invalid" });

      const stronger = strongerCandidate(candidate, eligible, tried);
      if (escalations < maxEscalations && stronger !== null && attempts < totalCallsCap) {
        escalations += 1;
        reason = "escalated";
        const existing = queue.findIndex((queued) => queued.candidate.alias === stronger.alias);
        if (existing >= 0) {
          qi = existing;
        } else {
          queue.push({ candidate: stronger });
          qi = queue.length - 1;
        }
        continue;
      }
      safeWaitUntil(c, telemetry.recordRequest({
        ...baseMetrics,
        modelAlias: candidate.alias,
        reason,
        status: 502,
        upstreamStatus: res.status,
        durationMs: Date.now() - startedAt,
        estimatedMicrousd: attemptCosts.reduce((sum, value) => sum + value, 0),
        errorCode: "router_upstream_failure",
        attempts,
        escalations,
        upstreamModel: candidate.entry.provider.upstreamModel,
        attemptTimeline,
      }).catch(() => undefined));
      persistObservation(false, candidate.alias, candidate.expectedCostUsd, "router_upstream_failure");
      persistAdaptiveObservation(false, candidate.alias, "router_upstream_failure");
      throw new RouterError(
        "router_upstream_failure",
        "upstream response failed structured-output validation",
      );
    }

    chosen = candidate;
    upstream = res;
    chosenAttemptStartedAt = attemptStartedAt;
    chosenHeadersAt = attemptStartedAt + currentAttempt.durationMs;
    chosenLane = lane;
    chosenUpstreamModel = laneUpstream;
    break;
  }

  if (chosen === null || upstream === null) {
    // Unreachable: the loop either commits or throws. Kept for totality.
    throw new RouterError("router_upstream_failure", "no upstream attempt produced a response");
  }

  // ---- Commit ------------------------------------------------------------
  // Post-commit bookkeeping: telemetry reflects the real end of the
  // body, and (auto modes with a session) the served route becomes the
  // new affinity value — never blocking the response.
  const shadowEnqueue = enqueueEligibleShadow({
    env: c.env,
    project: auth.project,
    request,
    requestId: reqId,
    policyVersion: policy.version,
    engineInput,
    features,
    primary: chosen,
    primaryCacheStatus: cacheDecision.status,
    killSwitch: cfg.killSwitch,
    primaryCompletion: bufferedText ?? undefined,
    nowMs: Date.now(),
  });
  const gatewayLogId = upstream.headers.get("cf-aig-log-id") ?? undefined;
  const initialProvider: ProviderTelemetry = {
    upstreamModel: chosenUpstreamModel ?? chosen.entry.provider.upstreamModel,
    generationId: upstream.headers.get("x-generation-id") ?? undefined,
    routerDecisionMs:
      chosenAttemptStartedAt === null ? undefined : Math.max(0, chosenAttemptStartedAt - startedAt),
    upstreamHeadersMs:
      chosenAttemptStartedAt === null || chosenHeadersAt === null
        ? undefined
        : Math.max(0, chosenHeadersAt - chosenAttemptStartedAt),
  };
  const finishMetrics = ({ outcome, provider }: StreamObservation): void => {
    const errorCode =
      outcome === "timeout"
        ? "router_upstream_timeout"
        : outcome === "error"
          ? "router_upstream_failure"
          : undefined;
    safeWaitUntil(c, telemetry.recordRequest({
      ...baseMetrics,
      modelAlias: chosen?.alias ?? "",
      reason,
      status: upstream?.status ?? 200,
      upstreamStatus: upstream?.status ?? null,
      durationMs: Date.now() - startedAt,
      estimatedMicrousd: attemptCosts.reduce((sum, value) => sum + value, 0),
      streamOutcome: outcome,
      fallbackCount: fallbackFailures,
      attempts,
      escalations,
      errorCode,
      provider,
      providerLane: chosenLane,
      upstreamModel: chosenUpstreamModel ?? chosen?.entry.provider.upstreamModel,
      gatewayLogId,
      attemptTimeline,
    }).catch(() => undefined));
    persistObservation(outcome === "completed", chosen?.alias ?? "", chosen?.expectedCostUsd ?? 0, errorCode);
    persistAdaptiveObservation(
      outcome === "completed",
      chosen?.alias ?? "",
      errorCode,
      shadowEnqueue,
    );
  };

  // Detached Stage-3 producer. This promise is never awaited on the HTTP
  // path; Queue/config failures cannot alter the already-selected primary.
  safeWaitUntil(
    c,
    shadowEnqueue.then((status) => {
      if (status !== "disabled") {
        logger.info(c, "shadow_enqueue", {
          project: auth.project.pseudonym,
          status,
          primaryAlias: chosen.alias,
          policyVersion: policy.version,
        });
      }
    }).catch(() => {
      logger.warn(c, "shadow_enqueue", {
        project: auth.project.pseudonym,
        status: "producer_error",
      });
    }),
  );

  if (
    affinityKVKey !== null &&
    cfg.derivationKeyPresent &&
    c.env.ROUTER_DERIVATION_KEY !== undefined
  ) {
    safeWaitUntil(
      c,
      writeAffinity(
        c.env.CACHE,
        affinityKVKey,
        chosen.alias,
        policy.version,
        policy.affinity.ttlSeconds,
        Date.now(),
      ).catch(() => undefined),
    );
  }

  // Bounded adaptive header value (ADR-0011 D9): opaque run id + keyed
  // segment pseudonym + cohort + reason; `none` when the overlay is off.
  const adaptiveHeader =
    overlay.active && c.env.ROUTER_DERIVATION_KEY !== undefined
      ? adaptiveHeaderValue(
          overlay.deployment.runId,
          await segmentPseudonym(c.env.ROUTER_DERIVATION_KEY, overlay.segmentKey),
          overlay.cohort,
          overlay.reason,
        )
      : "none";

  const headers = routerHeaders(reqId, {
    modelAlias: chosen.alias,
    reason,
    policyVersion: policy.version,
    cacheStatus: cacheDecision.status,
    lane: chosenLane,
    profile: profile?.id,
    complexityScore: features.complexityScore,
    complexityBand: complexityBand(features.complexityScore),
    mode: mode ?? "static",
    task: features.taskClass,
    taskSubtype: features.taskSubtype,
    classifier: `${features.classifierSource}:${features.classifierConfidence.toFixed(2)}`,
    fallbackCount: fallbackFailures,
    contentType: upstream.headers.get("content-type") ?? "application/json",
    ...(experimentCtx === null
      ? {}
      : { experiment: { id: experimentCtx.experiment.id, cohort: experimentCtx.cohort } }),
    adaptive: adaptiveHeader,
  });
  headers["x-router-jev"] = jev.status;
  headers["x-router-pool"] = pool;
  if (jev.status !== "skipped") {
    headers["x-router-jev-ms"] = String(jev.durationMs);
    if (jev.score !== undefined) headers["x-router-jev-score"] = jev.score.toFixed(3);
    if (jev.confidence !== undefined) headers["x-router-jev-confidence"] = jev.confidence.toFixed(3);
  }

  if (bufferedText !== null) {
    finishMetrics({
      outcome: "completed",
      provider: providerTelemetryFromJson(bufferedText, initialProvider),
    });
    return new Response(bufferedText, { status: upstream.status, headers });
  }
  if (upstream.body === null) {
    finishMetrics({ outcome: "completed", provider: initialProvider });
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(
    observeStreamEnd(upstream.body as ReadableStream<Uint8Array>, finishMetrics, {
      contentType: upstream.headers.get("content-type") ?? undefined,
      startedAt,
      upstreamStartedAt: chosenAttemptStartedAt ?? undefined,
      initial: initialProvider,
    }),
    {
      status: upstream.status,
      headers,
    },
  );
});

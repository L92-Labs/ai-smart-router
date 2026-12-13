/**
 * Test composition helpers: build a request-scoped environment with
 * fakes, seed projects/keys/policies, and issue requests against the
 * real Hono app via `app.request`.
 */
import type { AppEnv } from "../src/config";
import { generateProjectKey } from "../src/auth/keys";
import { LEGACY_MODELS } from "./legacy-models";
import { FakeD1, FakeKV, FakeQueue, FakeR2, FakeUpstream } from "./fakes";

export interface TestHarness {
  env: AppEnv;
  d1: FakeD1;
  kv: FakeKV;
  upstream: FakeUpstream;
  queue: FakeQueue;
  r2: FakeR2;
}

export function makeEnv(overrides: Record<string, unknown> = {}): TestHarness {
  const d1 = new FakeD1();
  const kv = new FakeKV();
  const upstream = new FakeUpstream();
  const queue = new FakeQueue();
  const r2 = new FakeR2();
  const ai = {
    gateway: () => ({
      run: async () => new Response("test gateway run was not injected", { status: 501 }),
    }),
  } as unknown as Ai;
  const env = {
    AI: ai,
    CACHE: kv as unknown as KVNamespace,
    DATA: r2,
    DB: d1 as unknown as D1Database,
    CORS_ORIGINS: "",
    CF_GATEWAY_ID: "test-gateway",
    ROUTER_KILL_SWITCH: "off",
    ROUTER_LIVE_LEARNING: "on",
    ROUTER_UPSTREAM_TOTAL_TIMEOUT_MS: "2000",
    ROUTER_UPSTREAM_FIRST_BYTE_TIMEOUT_MS: "1000",
    ROUTER_UPSTREAM_IDLE_TIMEOUT_MS: "500",
    ROUTER_MAX_BODY_BYTES: "65536",
    OPENROUTER_API_KEY: "test-only-openrouter-key",
    ROUTER_DERIVATION_KEY: "test-only-derivation-key",
    UPSTREAM: upstream,
    SHADOW_QUEUE: queue,
    ...overrides,
  } as unknown as AppEnv;
  return { env, d1, kv, upstream, queue, r2 };
}

export interface SeedProjectOptions {
  id?: string;
  name?: string;
  allowlist?: readonly string[];
  dailyRequestLimit?: number;
  status?: string;
  defaultMode?: string;
  defaultPool?: "all" | "glm" | "openai" | "anthropic" | "mistral";
  shadow?: {
    enabled?: boolean;
    targetAlias?: string | null;
    sampleBps?: number;
    perRequestCapMicrousd?: number;
    dailyCapMicrousd?: number;
    captureContent?: boolean;
    retentionDays?: number;
  };
}

export async function seedProject(
  d1: FakeD1,
  opts: SeedProjectOptions = {},
): Promise<string> {
  const id = opts.id ?? `proj-${Math.random().toString(36).slice(2, 10)}`;
  d1.projects.set(id, {
    id,
    name: opts.name ?? id,
    environment: "dev",
    status: opts.status ?? "active",
    default_mode: opts.defaultMode ?? "static:baseline",
    default_pool: opts.defaultPool ?? "all",
    allowed_models: JSON.stringify(
      opts.allowlist ?? LEGACY_MODELS,
    ),
    daily_request_limit: opts.dailyRequestLimit ?? 0,
    created_at: 1_700_000_000_000,
    shadow_enabled: opts.shadow?.enabled === true ? 1 : 0,
    shadow_target_alias: opts.shadow?.targetAlias ?? null,
    shadow_sample_bps: opts.shadow?.sampleBps ?? 0,
    shadow_per_request_cap_microusd: opts.shadow?.perRequestCapMicrousd ?? 0,
    shadow_daily_cap_microusd: opts.shadow?.dailyCapMicrousd ?? 0,
    shadow_capture_content: opts.shadow?.captureContent === true ? 1 : 0,
    shadow_retention_days: opts.shadow?.retentionDays ?? 30,
  });
  return id;
}

export interface SeedKeyOptions {
  role?: string;
  status?: string;
}

export async function seedKey(
  d1: FakeD1,
  projectId: string,
  opts: SeedKeyOptions = {},
): Promise<string> {
  const generated = await generateProjectKey();
  d1.keys.set(generated.prefix, {
    id: `key-${generated.prefix}`,
    prefix: generated.prefix,
    key_salt: generated.salt,
    key_hash: generated.hash,
    project_id: projectId,
    role: opts.role ?? "inference",
    status: opts.status ?? "active",
    created_at: 1_700_000_000_000,
  });
  return generated.full;
}

export interface SeedPolicyOptions {
  version?: string;
  status?: string;
  /** Raw policy document value; serialized as-is. */
  document: unknown;
  docHash?: string;
  acceptedAt?: number;
}

/** Seed an accepted (by default) D1 policy row for a project. */
export function seedPolicy(d1: FakeD1, projectId: string, opts: SeedPolicyOptions): void {
  d1.policies.set(`${projectId}:${opts.version ?? "v2"}`, {
    id: `pol-${projectId}-${opts.version ?? "v2"}`,
    project_id: projectId,
    version: opts.version ?? "v2",
    status: opts.status ?? "accepted",
    document: JSON.stringify(opts.document),
    doc_hash: opts.docHash ?? "invalid-hash-for-tests",
    created_at: 1_700_000_000_000,
    accepted_at: opts.acceptedAt ?? 1_700_000_000_001,
  });
}

/**
 * Seed a policy row from a document value the way the admin API would:
 * validate, canonicalize, and hash it, so Stage-4 hash verification
 * passes. Returns the version and canonical hash.
 */
export async function seedPolicyDocument(
  d1: FakeD1,
  projectId: string,
  opts: {
    document: unknown;
    status?: "draft" | "accepted" | "retired";
    version?: string;
  },
): Promise<{ version: string; docHash: string }> {
  const { validatePolicyDocument } = await import("../src/routing/policy");
  const { canonicalJson } = await import("../src/util/canonical");
  const { policyDocHash } = await import("../src/policy/loader");
  const policy = validatePolicyDocument(opts.document);
  if (policy === null) throw new Error("seedPolicyDocument: invalid policy document");
  const documentText = canonicalJson(policy);
  const docHash = await policyDocHash(policy);
  const version = opts.version ?? policy.version;
  const status = opts.status ?? "accepted";
  d1.policies.set(`${projectId}:${version}`, {
    id: `pol-${projectId}-${version}`,
    project_id: projectId,
    version,
    status,
    document: documentText,
    doc_hash: docHash,
    created_at: 1_700_000_000_000,
    accepted_at: status === "draft" ? null : 1_700_000_000_001,
    created_by_key_id: null,
    create_reason: null,
  });
  return { version, docHash };
}

/** Issue an admin API request with a project admin key. */
export async function adminRequest(
  env: AppEnv,
  key: string | null,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const { app } = await import("../src/index");
  const headers = new Headers(init.headers);
  if (init.body !== undefined && init.body !== null) {
    headers.set("content-type", "application/json");
  }
  if (key !== null) headers.set("authorization", `Bearer ${key}`);
  return app.request(`/v1/admin${path}`, { ...init, headers }, env);
}

/** Issue a feedback request with a project key. */
export async function feedbackRequest(
  env: AppEnv,
  key: string | null,
  body: unknown,
  init: RequestInit = {},
): Promise<Response> {
  const { app } = await import("../src/index");
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  if (key !== null) headers.set("authorization", `Bearer ${key}`);
  return app.request("/v1/router/feedback", {
    ...init,
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }, env);
}

/** Issue an arbitrary request against the app with fake bindings. */
export async function request(
  env: AppEnv,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const { app } = await import("../src/index");
  return app.request(path, init, env);
}

/** Issue a chat request against the app with a project key. */
export async function chatRequest(
  env: AppEnv,
  key: string | null,
  body: unknown,
  init: RequestInit = {},
): Promise<Response> {
  const { app } = await import("../src/index");
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  if (key !== null) headers.set("authorization", `Bearer ${key}`);
  return app.request("/v1/chat/completions", {
    ...init,
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }, env);
}

// ---- Stage-5 seed helpers ---------------------------------------------------

export interface SeedAdaptiveConfigOptions {
  enabled?: boolean;
  minTrainSamples?: number;
  minHoldoutSamples?: number;
  qualityMargin?: number;
  maxUncertainty?: number;
  holdoutBps?: number;
  explorationBps?: number;
  driftMinSamples?: number;
  driftMaxQualityDrop?: number;
  driftMaxErrorDelta?: number;
  requiredCostReductionBps?: number;
  retentionDays?: number;
}

export function seedAdaptiveConfig(d1: FakeD1, projectId: string, opts: SeedAdaptiveConfigOptions = {}): void {
  d1.adaptiveConfig.set(projectId, {
    project_id: projectId,
    enabled: opts.enabled === true ? 1 : 0,
    min_train_samples: opts.minTrainSamples ?? 100,
    min_holdout_samples: opts.minHoldoutSamples ?? 50,
    quality_margin: opts.qualityMargin ?? 0.05,
    max_uncertainty: opts.maxUncertainty ?? 0.25,
    holdout_bps: opts.holdoutBps ?? 1000,
    exploration_bps: opts.explorationBps ?? 200,
    drift_min_samples: opts.driftMinSamples ?? 50,
    drift_max_quality_drop: opts.driftMaxQualityDrop ?? 0.05,
    drift_max_error_delta: opts.driftMaxErrorDelta ?? 0.05,
    required_cost_reduction_bps: opts.requiredCostReductionBps ?? 2000,
    retention_days: opts.retentionDays ?? 90,
    updated_by_key_id: null,
    updated_at: 1_700_000_000_000,
    created_at: 1_700_000_000_000,
  });
}

export interface SeedPromotionOptions {
  state?: "accepted" | "retired";
  evidenceSource?: "shadow_report" | "stage4_experiment";
  evidenceId?: string;
  evidenceHash?: string;
  evidenceSampleCount?: number;
}

export function seedPromotion(
  d1: FakeD1,
  projectId: string,
  alias: string,
  opts: SeedPromotionOptions = {},
): void {
  const acceptedAt = 1_700_000_000_000;
  d1.promotions.set(`${projectId}:${alias}`, {
    id: `promo-${projectId}-${alias}`,
    project_id: projectId,
    alias,
    state: opts.state ?? "accepted",
    evidence_source: opts.evidenceSource ?? "stage4_experiment",
    evidence_id: opts.evidenceId ?? `exp-${alias}`,
    evidence_hash: opts.evidenceHash ?? "a".repeat(64),
    evidence_sample_count: opts.evidenceSampleCount ?? 40,
    accepted_by_key_id: null,
    accepted_pseudonym: "seed",
    accept_reason: "seed promotion",
    retired_by_key_id: null,
    retired_pseudonym: null,
    retire_reason: null,
    accepted_at: acceptedAt,
    retired_at: null,
    updated_at: acceptedAt,
  });
}

export interface SeedAdaptiveRunOptions {
  pool?: "all" | "glm" | "openai" | "anthropic";
  source?: "scheduled" | "admin";
  state?: "running" | "eligible" | "rejected" | "failed";
  decision?: "eligible" | "rejected";
  policyVersion?: string;
  policyHash?: string;
  config?: Record<string, unknown>;
  costReductionBps?: number | null;
  staticQualityLcb?: number | null;
  learnedQualityLcb?: number | null;
  rejectionCode?: string | null;
  createdAt?: number;
}

export function seedAdaptiveRun(
  d1: FakeD1,
  projectId: string,
  runId: string,
  opts: SeedAdaptiveRunOptions = {},
): void {
  const createdAt = opts.createdAt ?? 1_700_000_000_000;
  const state = opts.state ?? "eligible";
  d1.adaptiveRuns.set(runId, {
    id: runId,
    project_id: projectId,
    pool: opts.pool ?? "all",
    source: opts.source ?? "admin",
    source_policy_version: opts.policyVersion ?? "v2",
    source_policy_hash: opts.policyHash ?? "b".repeat(64),
    state,
    config_snapshot: JSON.stringify(opts.config ?? { schema: 1 }),
    config_hash: "c".repeat(64),
    train_window_start: createdAt - 86_400_000,
    train_window_end: createdAt,
    holdout_window_start: createdAt - 86_400_000,
    holdout_window_end: createdAt,
    train_count: 100,
    holdout_count: 60,
    static_holdout_n: 30,
    learned_holdout_n: 30,
    static_quality_lcb: opts.staticQualityLcb ?? 0.9,
    learned_quality_lcb: opts.learnedQualityLcb ?? 0.88,
    static_reward_mean: null,
    learned_reward_mean: null,
    static_error_rate: 0.02,
    learned_error_rate: 0.03,
    static_p95_latency_ms: 1000,
    learned_p95_latency_ms: 900,
    static_cost_per_success_microusd: 1000,
    learned_cost_per_success_microusd: 400,
    cost_reduction_bps: opts.costReductionBps === undefined ? 6000 : opts.costReductionBps,
    cost_components: '{"schema":1}',
    segment_count: 1,
    decision: opts.decision ?? (state === "eligible" ? "eligible" : "rejected"),
    rejection_code: opts.rejectionCode ?? null,
    failure_code: null,
    draft_hash: "d".repeat(64),
    created_at: createdAt,
    finished_at: state === "running" ? null : createdAt + 1,
    updated_at: createdAt + 1,
  });
}

export interface SeedSegmentRouteOptions {
  selectedAlias?: string;
  explorationAlias?: string | null;
  confident?: boolean;
  samplesTrain?: number;
}

export function seedSegmentRoute(
  d1: FakeD1,
  runId: string,
  segmentKey: string,
  opts: SeedSegmentRouteOptions = {},
): void {
  d1.adaptiveSegments.set(`${runId}:${segmentKey}`, {
    run_id: runId,
    segment_key: segmentKey,
    selected_alias: opts.selectedAlias ?? "glm-5.3-flash",
    safe_alias: "static:baseline",
    exploration_alias: opts.explorationAlias === undefined ? "glm-5.3" : opts.explorationAlias,
    samples_train: opts.samplesTrain ?? 100,
    reward_mean: 0.5,
    reward_lcb: 0.4,
    uncertainty: 0.1,
    success_rate: 0.95,
    error_rate: 0.05,
    p95_latency_ms: 900,
    cost_per_success_microusd: 400,
    total_cost_microusd: 40_000,
    confident: (opts.confident ?? true) ? 1 : 0,
    created_at: 1_700_000_000_000,
  });
}

export function seedAdaptiveDeployment(
  d1: FakeD1,
  projectId: string,
  runId: string,
  opts: { state?: "active" | "reverted"; id?: string; policyVersion?: string; policyHash?: string } = {},
): string {
  const id = opts.id ?? `dep-${projectId}`;
  d1.adaptiveDeployments.set(projectId, {
    id,
    project_id: projectId,
    run_id: runId,
    state: opts.state ?? "active",
    source_policy_version: opts.policyVersion ?? "v2",
    source_policy_hash: opts.policyHash ?? "b".repeat(64),
    previous_policy_version: opts.policyVersion ?? "v2",
    previous_policy_hash: opts.policyHash ?? "b".repeat(64),
    activated_by_key_id: null,
    activated_pseudonym: "seed",
    activation_reason: "seed deployment",
    activated_at: 1_700_000_000_000,
    reverted_by_key_id: null,
    reverted_pseudonym: null,
    revert_reason: null,
    reverted_at: null,
    updated_at: 1_700_000_000_000,
  });
  return id;
}

export interface SeedAdaptiveObservationOptions {
  pool?: "all" | "glm" | "openai" | "anthropic";
  deploymentId?: string;
  runId?: string;
  cohort?: "holdout" | "learned" | "explore" | "safe";
  alias?: string;
  segmentKey?: string;
  taskClass?: string;
  success?: boolean;
  durationMs?: number;
  totalMicrousd?: number;
  createdAt?: number;
}

export function seedAdaptiveObservation(
  d1: FakeD1,
  projectId: string,
  requestId: string,
  opts: SeedAdaptiveObservationOptions = {},
): void {
  d1.adaptiveObservations.set(`${projectId}:${requestId}`, {
    project_id: projectId,
    pool: opts.pool ?? "all",
    request_id: requestId,
    run_id: opts.runId ?? "arun-seed",
    deployment_id: opts.deploymentId ?? `dep-${projectId}`,
    segment_key: opts.segmentKey ?? '["seg","v1","unknown","unknown","text","unknown","unknown","unknown","unknown","unknown"]',
    cohort: opts.cohort ?? "safe",
    policy_version: "v2",
    model_alias: opts.alias ?? "glm-5.3",
    task_class: opts.taskClass ?? "unknown",
    success: opts.success === false ? 0 : 1,
    error_code: null,
    duration_ms: opts.durationMs ?? 500,
    total_microusd: opts.totalMicrousd ?? 1000,
    cost_components: '{"schema":1}',
    created_at: opts.createdAt ?? 1_700_000_000_000,
  });
}

/** Issue an adaptive admin API request with a project admin key. */
export async function adaptiveAdminRequest(
  env: AppEnv,
  key: string | null,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const { app } = await import("../src/index");
  const headers = new Headers(init.headers);
  if (init.body !== undefined && init.body !== null) {
    headers.set("content-type", "application/json");
  }
  if (key !== null) headers.set("authorization", `Bearer ${key}`);
  return app.request(`/v1/admin/adaptive${path}`, { ...init, headers }, env);
}

/** Router error envelope returned by every /v1 failure (TRD §5). */
export interface RouterErrorEnvelope {
  error: {
    type: string;
    code: string;
    message: string;
    request_id: string;
    details?: Array<{ path: string; code: string }>;
  };
}

/**
 * Read a JSON response body as `T`. `Response.json()` types as
 * `Promise<unknown>`; this is the single, explicit, central narrowing
 * point for tests instead of scattered per-line casts.
 */
export async function readJson<T>(res: Response): Promise<T> {
  const body: unknown = await res.json();
  return body as T;
}

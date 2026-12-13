"use client";

/**
 * Stage-4 operator control page (ADR-0010 D6).
 *
 * A functional, accessible project control surface that drives the real
 * /v1/admin API through the same-origin dashboard Worker. Cloudflare Access
 * supplies person identity; D1 organization membership supplies project scope.
 * Destructive operations (publish, rollback, stop, guardrail evaluate)
 * use native two-step confirmation forms (prepare -> confirm), not
 * custom keyboard behavior.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useParams } from "next/navigation";
import { RouterIcon, type RouterIconName } from "../../components/router-icon";
import { RequestPath } from "../../components/request-path";
import { AgentSetup } from "../../components/agent-setup";
import { Overview } from "../../components/overview";
import { Playground, type PlaygroundProfileOption } from "../../components/playground";
import type { AttentionTarget } from "../../lib/attention";
import { MODEL_POOLS, type ModelPool } from "@ai-smart-router/shared";
import type { ActivityRow, CatalogStatusResponse, CreditsStatus, ExperimentRow, GuardrailStatus } from "../../lib/console-types";
import { activityCost, formatCost, formatDuration, formatTime, formatUsd, outcomeLabel } from "../../lib/format";
import { buildWalletRows } from "../../lib/provider-wallets";

const DEFAULT_API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787";

interface PolicyRow {
  version: string;
  status: "draft" | "accepted" | "retired";
  docHash: string;
  createdAt: number;
  acceptedAt: number | null;
  createReason: string | null;
}

interface AuditRow {
  id: string;
  actorPseudonym: string;
  action: string;
  targetType: string;
  targetId: string;
  beforeHash: string | null;
  afterHash: string | null;
  reason: string;
  createdAt: number;
}

interface Summary {
  project: { id: string; pseudonym: string; environment: string; status: string; defaultMode: string; defaultPool: ModelPool; shadow: null | { enabled: boolean; targetAlias: string | null; sampleBps: number; perRequestCapMicrousd: number; dailyCapMicrousd: number; captureContent: boolean; retentionDays: number } };
  acceptedPolicy: { version: string; docHash: string } | null;
  policies: PolicyRow[];
  experiments: ExperimentRow[];
  audit: AuditRow[];
  poolAudit: Array<{ actorPseudonym: string; oldPool: ModelPool; newPool: ModelPool; reason: string; createdAt: number }>;
}

interface DashboardSession {
  user: { id: string; email: string; name: string | null };
  organizations: Array<{
    id: string;
    slug: string;
    name: string;
    role: "owner" | "admin" | "member" | "viewer";
    projects: Array<{ id: string; name: string; environment: string; status: string }>;
  }>;
}

interface AdaptiveConfig {
  schema: 1;
  enabled: boolean;
  safeSelector: "static:baseline";
  minTrainSamples: number;
  minHoldoutSamples: number;
  qualityMargin: number;
  maxUncertainty: number;
  holdoutBps: number;
  explorationBps: number;
  driftMinSamples: number;
  driftMaxQualityDrop: number;
  driftMaxErrorDelta: number;
  requiredCostReductionBps: number;
  retentionDays: number;
}

interface AdaptivePromotion {
  alias: string;
  state: "accepted" | "retired";
  evidenceSource: "shadow_report" | "stage4_experiment";
  evidenceId: string;
  evidenceSampleCount: number;
  acceptedPseudonym: string;
  acceptReason: string;
  acceptedAt: number;
}

interface AdaptiveRun {
  id: string;
  pool: ModelPool;
  source: "scheduled" | "admin";
  state: "running" | "eligible" | "rejected" | "failed";
  decision: "eligible" | "rejected";
  rejectionCode: string | null;
  sourcePolicyVersion: string;
  trainCount: number;
  holdoutCount: number;
  staticHoldoutN: number;
  learnedHoldoutN: number;
  costReductionBps: number | null;
  staticCostPerSuccessMicrousd: number | null;
  learnedCostPerSuccessMicrousd: number | null;
  segmentCount: number;
  createdAt: number;
}

type NamedPool = Exclude<ModelPool, "all">;
interface PoolServingStatus {
  pool: NamedPool;
  deployment: { id: string; runId: string; state: "staged" | "reverted" } | null;
  serving: { id: string; runId: string; activatedAt: number } | null;
  canaryBps: number;
  globalEnabled: boolean;
  effectiveServing: boolean;
  drift: AdaptiveSummary["drift"];
  promotions: AdaptivePromotion[];
}

interface AdaptiveSummary {
  config: AdaptiveConfig;
  configUpdatedAt: number | null;
  liveLearning: {
    environmentAllowed: boolean;
    projectEnabled: boolean;
    effective: boolean;
  };
  promotions: AdaptivePromotion[];
  runs: AdaptiveRun[];
  deployment: {
    runId: string;
    state: "inactive" | "active" | "reverted";
    activatedPseudonym: string;
    activationReason: string;
    activatedAt: number;
    revertReason: string | null;
  } | null;
  drift: {
    decision: "hold" | "revert";
    breaches: string[];
    learned: { n: number; errorRate: number; successRate: number };
    staticArm: { n: number; errorRate: number; successRate: number };
  } | null;
  audit: AuditRow[];
}

interface ActivityResponse {
  items: ActivityRow[];
  page: { limit: number; offset: number; returned: number; hasMore: boolean };
  privacy: { contentCaptured: false; costKind: "per_request_provenance" };
}

interface ShadowReportResponse {
  alias: string;
  since: number;
  report: {
    decision: "insufficient_evidence" | "hold" | "candidate";
    sampleSize: number;
    pairedValidatorSamples: number;
    quality: { passRate: number | null; wilson95: [number, number] | null };
    pairedQuality: { shadowWins: number; primaryWins: number; agreements: number; passRateDelta: number | null };
    latency: { meanMs: number | null; p95Ms: number | null };
    failures: { count: number; rate: number | null };
    cost: { shadowEstimatedMicrousd: number; shadowActualMicrousd: number; primaryEstimatedMicrousd: number; estimatedRatio: number | null };
    limitations: string[];
  };
  evaluations: Array<{ jobId: string; requestId: string; primaryAlias: string; shadowAlias: string; taskClass: string; primaryValid: boolean | null; shadowValid: boolean | null; shadowLatencyMs: number | null; providerStatus: number | null; failureCode: string | null; estimatedMicrousd: number; actualMicrousd: number | null; createdAt: number }>;
  contentCaptured: false;
}

type ConsoleSection = "overview" | "activity" | "routing" | "playground" | "evaluations" | "experiments" | "adaptive" | "settings";
type ActivityView = "requests" | "errors" | "fallbacks";
type ActivityRange = "all" | "hour" | "day";
type SettingsTab = "general" | "connect" | "security" | "providers" | "privacy" | "api" | "keys" | "audit";

type ProviderRoutingMode = "balanced" | "lowest_cost" | "fastest_ttft" | "highest_throughput" | "pinned";
type AutoMode = "intelligence" | "balance" | "cost";
type ComplexityHint = "auto" | "simple" | "standard" | "complex";
interface ProviderRoutingSummary {
  config: {
    schema: 1;
    mode: ProviderRoutingMode;
    pinnedProvider: string | null;
    allowFallbacks: boolean;
    zdr: boolean;
    dataCollection: "allow" | "deny";
    preferredMaxLatencySeconds: number | null;
    preferredMinThroughput: number | null;
  };
  updatedAt: number | null;
  audit: Array<{ id: string; actorPseudonym: string; beforeHash: string; afterHash: string; reason: string; createdAt: number }>;
}

interface ApiKeyMeta { id: string; prefix: string; role: "inference" | "feedback" | "admin"; status: "active" | "revoked"; createdAt: number; lastUsedAt: number | null; current: boolean }

interface TaskRouteRow { taskKey: string; alias: string; updatedAt: number; updatedBy?: string }

interface TaskRoutesResponse {
  routes: TaskRouteRow[];
  audit: Array<{ actorPseudonym: string; taskKey: string; oldAlias: string | null; newAlias: string | null; reason: string; createdAt: number }>;
}

/** Task families + subtypes operators can pin (ADR-0029); mirrors the API taxonomy. */
const TASK_ROUTE_FAMILIES = [
  "structured-extraction", "classification", "code-generation", "tool-agent",
  "rag", "support", "general-generation", "unknown",
] as const;
const TASK_ROUTE_SUBTYPES = [
  "agent-tool-use", "code-debugging", "code-review", "code-refactor",
  "code-architecture", "code-generation", "ui-implementation", "data-extraction",
  "classification", "retrieval-qa", "research-synthesis", "math-reasoning",
  "long-horizon-planning", "summarization", "translation", "creative-writing",
  "customer-support", "general-qa", "general-generation",
] as const;

const PROFILE_LANES = ["zai", "openai", "anthropic", "mistral", "openrouter"] as const;
type ProfileLaneId = (typeof PROFILE_LANES)[number];

interface RoutingProfileRow {
  profileId: string;
  modelPool: ModelPool;
  providerPool: ProfileLaneId[];
  isDefault: boolean;
  updatedAt: number;
}

interface RoutingProfilesResponse {
  profiles: RoutingProfileRow[];
  builtIns: Array<{ id: string; modelPool: ModelPool; providerPool: ProfileLaneId[]; description: string; shadowedByCustom: boolean }>;
  audit: Array<{ actorPseudonym: string; profileId: string; beforeJson: string | null; afterJson: string | null; reason: string; createdAt: number }>;
  defaultProfileId: string | null;
}

type ConfirmAction =
  | { kind: "publish"; version: string }
  | { kind: "rollback"; version: string }
  | { kind: "stop"; experimentId: string }
  | { kind: "evaluate"; experimentId: string };

const DEFAULT_GUARDRAILS = `{
  "schema": 1,
  "minSample": 200,
  "qualityMargin": 0.05,
  "maxErrorRateDelta": 0.05,
  "maxP95RegressionPct": 20,
  "treatmentSpendCapMicrousd": 5000000
}`;

function shortHash(hash: string | null): string {
  if (hash === null) return "—";
  return hash.slice(0, 12);
}

export default function ProjectControlPage() {
  const params = useParams<{ id: string }>();
  const projectId = params?.id ?? "";
  const dashboardProjectBase = `/api/projects/${encodeURIComponent(projectId)}`;

  const [session, setSession] = useState<DashboardSession | null>(null);
  const [loadingSession, setLoadingSession] = useState(true);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [guardrail, setGuardrail] = useState<GuardrailStatus | null>(null);
  const [adaptive, setAdaptive] = useState<AdaptiveSummary | null>(null);
  const [poolServing, setPoolServing] = useState<Partial<Record<NamedPool, PoolServingStatus>>>({});
  const [activity, setActivity] = useState<ActivityRow[]>([]);
  const [catalog, setCatalog] = useState<CatalogStatusResponse | null>(null);
  const [providerRouting, setProviderRouting] = useState<ProviderRoutingSummary | null>(null);
  const [credits, setCredits] = useState<CreditsStatus | null>(null);
  const [taskRoutes, setTaskRoutes] = useState<TaskRoutesResponse | null>(null);
  const [profiles, setProfiles] = useState<RoutingProfilesResponse | null>(null);
  const [shadow, setShadow] = useState<ShadowReportResponse | null>(null);
  const [apiKeys, setApiKeys] = useState<ApiKeyMeta[]>([]);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<ConsoleSection>("overview");
  const [intent, setIntent] = useState<NavIntent>({ nonce: 0 });

  useEffect(() => {
    const fromHash = (): void => {
      const section = sectionFromSlug(window.location.hash.slice(1));
      if (section !== null) setActiveSection(section);
    };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);

  const openSection = useCallback((section: ConsoleSection, next?: Omit<NavIntent, "nonce" | "focus">): void => {
    // A plain tab click on the active section keeps its filters; intents always remount the target.
    if (next !== undefined || section !== activeSection) setIntent((current) => ({ ...next, focus: next?.requestId !== undefined ? "detail" : "title", nonce: current.nonce + 1 }));
    setActiveSection(section);
    window.history.replaceState(null, "", `#${SECTION_SLUGS[section]}`);
  }, [activeSection]);

  // After navigation, move focus to the new content so keyboard and screen-reader users are not left on <body>.
  useEffect(() => {
    if (intent.nonce === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const target = intent.focus === "detail" ? document.querySelector<HTMLElement>(".activity-detail") : document.querySelector<HTMLElement>(".console-page-head .page-title");
      if (target === null) return;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [intent]);

  const navigate = useCallback((target: AttentionTarget): void => {
    if (target.kind === "request") openSection("activity", { requestId: target.requestId });
    else if (target.kind === "requests") openSection("activity", { activityView: target.view });
    else if (target.kind === "settings") openSection("settings", { settingsTab: target.tab });
    else openSection(target.kind);
  }, [openSection]);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorScope, setErrorScope] = useState<"connect" | "policy" | "experiment" | "adaptive" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmReason, setConfirmReason] = useState("");

  const authHeaders = useCallback(
    (): HeadersInit => ({
      "content-type": "application/json",
    }),
    [],
  );

  const load = useCallback(async (): Promise<void> => {
    const [res, adaptiveResponse, activityResponse, catalogResponse, keysResponse, providerRoutingResponse, creditsResponse, taskRoutesResponse, profilesResponse] = await Promise.all([
      fetch(`${dashboardProjectBase}/admin/summary`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/adaptive`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/activity?limit=100`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/catalog`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/keys`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/provider-routing`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/credits`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/task-routes`, { headers: authHeaders() }),
      fetch(`${dashboardProjectBase}/admin/routing-profiles`, { headers: authHeaders() }),
    ]);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
    }
    const next = (await res.json()) as Summary;
    setSummary(next);
    if (!adaptiveResponse.ok) {
      const body = (await adaptiveResponse.json().catch(() => null)) as
        | { error?: { message?: string } }
        | null;
      throw new Error(body?.error?.message ?? `HTTP ${adaptiveResponse.status}`);
    }
    setAdaptive((await adaptiveResponse.json()) as AdaptiveSummary);
    const poolStatuses = await Promise.all((["glm", "openai", "anthropic"] as const).map(async (pool) => {
      const response = await fetch(`${dashboardProjectBase}/admin/adaptive/pool-serving?pool=${pool}`, { headers: authHeaders() });
      if (!response.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      if (typeof body !== "object" || body === null || !("pool" in body) || body.pool !== pool ||
        !("canaryBps" in body) || typeof body.canaryBps !== "number") return null;
      return body as PoolServingStatus;
    }));
    setPoolServing(Object.fromEntries(poolStatuses.filter((item): item is PoolServingStatus => item !== null)
      .map((item) => [item.pool, item])) as Partial<Record<NamedPool, PoolServingStatus>>);
    if (!activityResponse.ok) {
      const body = (await activityResponse.json().catch(() => null)) as
        | { error?: { message?: string } }
        | null;
      throw new Error(body?.error?.message ?? `HTTP ${activityResponse.status}`);
    }
    setActivity(((await activityResponse.json()) as ActivityResponse).items);
    if (!catalogResponse.ok) {
      const body = (await catalogResponse.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new Error(body?.error?.message ?? `HTTP ${catalogResponse.status}`);
    }
    setCatalog((await catalogResponse.json()) as CatalogStatusResponse);
    if (!keysResponse.ok) throw new Error(`HTTP ${keysResponse.status}`);
    setApiKeys(((await keysResponse.json()) as { keys: ApiKeyMeta[] }).keys);
    if (!providerRoutingResponse.ok) throw new Error(`HTTP ${providerRoutingResponse.status}`);
    setProviderRouting((await providerRoutingResponse.json()) as ProviderRoutingSummary);
    // Older deployed API workers (and test mocks) may not serve the two
    // newer endpoints; only accept well-shaped bodies, else degrade to null.
    const creditsBody = (await creditsResponse.json().catch(() => null)) as CreditsStatus | null;
    setCredits(creditsBody !== null && creditsBody.providers !== undefined ? creditsBody : null);
    const taskRoutesBody = (await taskRoutesResponse.json().catch(() => null)) as TaskRoutesResponse | null;
    setTaskRoutes(taskRoutesBody !== null && Array.isArray(taskRoutesBody.routes) ? taskRoutesBody : null);
    const profilesBody = (await profilesResponse.json().catch(() => null)) as RoutingProfilesResponse | null;
    setProfiles(profilesBody !== null && Array.isArray(profilesBody.profiles) ? profilesBody : null);
    const shadowAlias = next.project.shadow?.targetAlias;
    if (shadowAlias !== null && shadowAlias !== undefined) {
      const shadowResponse = await fetch(`${dashboardProjectBase}/admin/shadow/report?alias=${encodeURIComponent(shadowAlias)}&days=30`, { headers: authHeaders() });
      setShadow(shadowResponse.ok ? (await shadowResponse.json()) as ShadowReportResponse : null);
    } else {
      setShadow(null);
    }
    const running = next.experiments.find((experiment) => experiment.state === "running");
    if (running !== undefined) {
      const gr = await fetch(`${dashboardProjectBase}/admin/experiments/${running.id}/guardrails`, {
        headers: authHeaders(),
      });
      if (gr.ok) setGuardrail((await gr.json()) as GuardrailStatus);
      else setGuardrail(null);
    } else {
      setGuardrail(null);
    }
    setLastSyncedAt(Date.now());
  }, [authHeaders, dashboardProjectBase]);

  useEffect(() => {
    let cancelled = false;
    async function bootstrap(): Promise<void> {
      setLoadingSession(true);
      setError(null);
      setErrorScope(null);
      try {
        const response = await fetch("/api/session", { headers: { accept: "application/json" } });
        const body = await response.json().catch(() => null) as DashboardSession | { error?: { message?: string } } | null;
        if (!response.ok || body === null || !("user" in body)) {
          const message = body !== null && "error" in body ? body.error?.message : undefined;
          throw new Error(message ?? `HTTP ${response.status}`);
        }
        const canOpenProject = body.organizations.some((organization) =>
          organization.projects.some((project) => project.id === projectId),
        );
        if (!canOpenProject) throw new Error("You do not have access to this project.");
        if (!cancelled) setSession(body);
        await load();
      } catch (err) {
        if (!cancelled) {
          setSummary(null);
          setError(err instanceof Error ? err.message : "Cloudflare Access session failed");
          setErrorScope("connect");
        }
      } finally {
        if (!cancelled) setLoadingSession(false);
      }
    }
    void bootstrap();
    return () => { cancelled = true; };
  }, [load, projectId]);

  async function post(
    path: string,
    body: unknown,
    scope: "policy" | "experiment" | "adaptive",
  ): Promise<boolean> {
    setBusy(true);
    setError(null);
    setErrorScope(null);
    setNotice(null);
    try {
      const res = await fetch(`${dashboardProjectBase}/admin${path}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(body),
      });
      const payload = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: { message?: string } }
        | null;
      if (!res.ok) {
        throw new Error(payload?.error?.message ?? `HTTP ${res.status}`);
      }
      setNotice("Command applied.");
      setConfirmAction(null);
      setConfirmReason("");
      await load();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "command failed");
      setErrorScope(scope);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function createApiKey(role: ApiKeyMeta["role"], reason: string): Promise<void> {
    const response = await fetch(`${dashboardProjectBase}/admin/keys`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ role, reason }) });
    const body = await response.json().catch(() => null) as { key?: string; error?: { message?: string } } | null;
    if (!response.ok || body?.key === undefined) throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
    setCreatedKey(body.key);
    await load();
  }

  async function revokeApiKey(id: string, reason: string): Promise<void> {
    const response = await fetch(`${dashboardProjectBase}/admin/keys/${encodeURIComponent(id)}/revoke`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ reason }) });
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (!response.ok) throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
    await load();
  }

  async function updateProviderRouting(config: ProviderRoutingSummary["config"], reason: string): Promise<void> {
    const response = await fetch(`${dashboardProjectBase}/admin/provider-routing`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        mode: config.mode,
        pinnedProvider: config.pinnedProvider,
        allowFallbacks: config.allowFallbacks,
        zdr: config.zdr,
        dataCollection: config.dataCollection,
        preferredMaxLatencySeconds: config.preferredMaxLatencySeconds,
        preferredMinThroughput: config.preferredMinThroughput,
        reason,
      }),
    });
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (!response.ok) throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
    await load();
  }

  async function updateDefaultPool(pool: ModelPool, reason: string): Promise<void> {
    const response = await fetch(`${dashboardProjectBase}/admin/project/default-pool`, {
      method: "POST", headers: authHeaders(), body: JSON.stringify({ pool, reason }),
    });
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (!response.ok) throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
    await load();
  }

  /** Set or clear one task-route pin (ADR-0029); `alias: null` removes it. */
  async function updateTaskRoute(taskKey: string, alias: string | null, reason: string): Promise<void> {
    const response = await fetch(`${dashboardProjectBase}/admin/task-routes`, {
      method: "POST", headers: authHeaders(), body: JSON.stringify({ taskKey, alias, reason }),
    });
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (!response.ok) throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
    await load();
  }

  /** Create/update or delete a routing profile (ADR-0031). */
  async function mutateRoutingProfile(
    action: "set" | "delete",
    body: { profileId: string; modelPool?: string; providerPool?: string[]; isDefault?: boolean; reason: string },
  ): Promise<void> {
    const response = await fetch(`${dashboardProjectBase}/admin/routing-profiles${action === "delete" ? "/delete" : ""}`, {
      method: "POST", headers: authHeaders(),
      body: JSON.stringify(action === "delete"
        ? { profileId: body.profileId, reason: body.reason }
        : { profileId: body.profileId, modelPool: body.modelPool, providerPool: body.providerPool, isDefault: body.isDefault, reason: body.reason }),
    });
    const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (!response.ok) throw new Error(payload?.error?.message ?? `HTTP ${response.status}`);
    await load();
  }

  const runningExperiment = summary?.experiments.find((e) => e.state === "running") ?? null;

  if (loadingSession || summary === null) {
    return (
      <main className="connect-page">
        <section aria-labelledby="connect-heading" className="connect-card">
          <div className="connect-intro">
            <div className="sidebar-brand"><span className="brand-mark" aria-hidden="true"><RouterIcon name="routing" size={18} /></span><span>Smart Router</span></div>
            <p className="eyebrow">Cloudflare control plane</p>
            <h1 id="connect-heading" className="ctl-h1">See every routing decision.</h1>
            <p className="ctl-lead">Open <code>{projectId || "your project"}</code> to inspect model selection, cost, latency, fallbacks, experiments, and policy changes.</p>
            <ul className="connect-benefits">
              <li><RouterIcon name="activity" /><span><strong>Request observability</strong>Filter traffic and inspect the complete routing timeline.</span></li>
              <li><RouterIcon name="routing" /><span><strong>Bounded control</strong>Policies and experiments remain protected by explicit guardrails.</span></li>
              <li><RouterIcon name="lock" /><span><strong>Private by default</strong>Prompts and completions never enter the activity ledger.</span></li>
            </ul>
          </div>
          <div className="connect-panel">
            <div><p className="eyebrow">Project access</p><h2>{loadingSession ? "Signing you in…" : "Access unavailable"}</h2><p>{loadingSession ? "Cloudflare Access is resolving your organization and project permissions." : "Your Access identity could not open this project."}</p></div>
            <div className="privacy-callout"><RouterIcon name="lock" size={16} /><span>No admin token is required. Your verified identity is mapped to an organization membership at the edge.</span></div>
            {error !== null && errorScope === "connect" && <p role="alert" className="ctl-error">{error}</p>}
            {!loadingSession && <a className="btn btn-primary connect-button" href="/cdn-cgi/access/logout">Sign in with another account<RouterIcon name="next" size={16} /></a>}
          </div>
          <RequestPath />
        </section>
      </main>
    );
  }

  const policyProps: ConfirmableProps & {
    policies: PolicyRow[];
    error: string | null;
    onCreateDraft: (policy: unknown, reason: string) => Promise<boolean>;
  } = {
    policies: summary.policies,
    error: errorScope === "policy" ? error : null,
    confirmAction,
    confirmReason,
    setConfirmReason,
    busy,
    onPrepare: (action) => { setConfirmAction(action); setConfirmReason(""); },
    onCancel: () => setConfirmAction(null),
    onConfirm: () => {
      if (confirmAction?.kind === "publish") void post(`/policies/${confirmAction.version}/publish`, { reason: confirmReason }, "policy");
      if (confirmAction?.kind === "rollback") void post(`/policies/${confirmAction.version}/rollback`, { reason: confirmReason }, "policy");
    },
    onCreateDraft: (policy, reason) => post("/policies", { policy, reason }, "policy"),
  };

  const experimentProps: ConfirmableProps & {
    experiments: ExperimentRow[];
    error: string | null;
    onStart: (experimentId: string) => void;
    onCreate: (body: unknown) => void;
  } = {
    experiments: summary.experiments,
    error: errorScope === "experiment" ? error : null,
    confirmAction,
    confirmReason,
    setConfirmReason,
    busy,
    onPrepare: (action) => { setConfirmAction(action); setConfirmReason(""); },
    onCancel: () => setConfirmAction(null),
    onConfirm: () => {
      if (confirmAction?.kind === "stop") void post(`/experiments/${confirmAction.experimentId}/stop`, { reason: confirmReason }, "experiment");
      if (confirmAction?.kind === "evaluate") void post(`/experiments/${confirmAction.experimentId}/guardrails/evaluate`, { reason: confirmReason }, "experiment");
    },
    onStart: (experimentId) => { void post(`/experiments/${experimentId}/start`, { reason: "start via dashboard" }, "experiment"); },
    onCreate: (body) => { void post("/experiments", body, "experiment"); },
  };

  const sectionMeta: Record<ConsoleSection, { label: string; description: string }> = {
    overview: { label: "Overview", description: "Where requests go, what failed, and what needs a decision." },
    activity: { label: "Requests", description: "Every routed request with its model, lane, latency, and cost." },
    routing: { label: "Routing", description: "Routing modes, task overrides, model catalog, and policies." },
    playground: { label: "Playground", description: "Chat with the live router and see how each reply was routed." },
    evaluations: { label: "Evals", description: "Shadow evidence and human feedback." },
    experiments: { label: "Experiments", description: "Candidate routes compared against a static control." },
    adaptive: { label: "Learning", description: "Bounded learning runs and promotion evidence." },
    settings: { label: "Settings", description: "Access, providers, keys, endpoints, and audit history." },
  };
  const organizationName = session?.organizations.find((organization) => organization.projects.some((project) => project.id === summary.project.id))?.name ?? null;

  return (
    <div className="console-shell">
      <header className="console-top">
        <div className="console-bar">
          <span className="brand-mark" aria-hidden="true"><RouterIcon name="routing" size={14} /></span>
          <div className="console-crumbs">
            {organizationName !== null && <><span>{organizationName}</span><span aria-hidden="true" className="console-crumb-sep">/</span></>}
            <strong>{summary.project.id}</strong>
            <span className="env-pill">{summary.project.environment}</span>
          </div>
          <div className="console-bar-actions">
            <BaseUrlButton value={`${DEFAULT_API_BASE}/v1`} />
            <button type="button" className="btn btn-primary btn-small" onClick={() => openSection("settings", { settingsTab: "connect" })}>Connect an agent</button>
            {session !== null && <span className="console-user" title="Signed in with Cloudflare Access">{session.user.name ?? session.user.email}</span>}
            <button type="button" className="icon-btn" aria-label="Refresh project data" disabled={busy} onClick={() => void load()}><RouterIcon name="refresh" /></button>
          </div>
        </div>
        <nav className="console-tabs" aria-label="Project sections">
          {CONSOLE_SECTIONS.map((section) => (
            <a
              key={section}
              href={`#${SECTION_SLUGS[section]}`}
              className={activeSection === section ? "active" : undefined}
              aria-current={activeSection === section ? "page" : undefined}
              onClick={(event) => { event.preventDefault(); openSection(section); }}
            >
              {sectionMeta[section].label}
              {section === "activity" && activity.length > 0 && <span className="console-tab-count ctl-nums">{activity.length}</span>}
              {section === "experiments" && runningExperiment !== null && <span className="console-tab-count">1 live</span>}
            </a>
          ))}
        </nav>
      </header>

      <main className="console-main">
        <header className="console-page-head">
          <div>
            <h1 className="page-title" tabIndex={-1}>{sectionMeta[activeSection].label}</h1>
            <p className="page-description">{sectionMeta[activeSection].description}</p>
          </div>
          {lastSyncedAt !== null && <span className="sync-time ctl-nums">Synced {new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(lastSyncedAt)}</span>}
        </header>

        {notice !== null && <p className="ctl-notice">{notice}</p>}
        {activeSection === "overview" && (
          <Overview activity={activity} catalog={catalog} credits={credits} guardrail={guardrail} runningExperiment={runningExperiment} onNavigate={navigate} />
        )}
        {activeSection === "activity" && <ActivitySection key={intent.nonce} rows={activity} busy={busy} onRefresh={() => void load()} initialView={intent.activityView} initialSelectedId={intent.requestId ?? null} />}
        {activeSection === "routing" && <div className="page-stack"><RoutingStudio catalog={catalog} activity={activity} apiBase={DEFAULT_API_BASE} defaultPool={summary.project.defaultPool} /><RoutingProfilesPanel profiles={profiles} onMutate={(action, body) => mutateRoutingProfile(action, body)} /><TaskRoutesPanel routes={taskRoutes} catalog={catalog} onUpdate={(taskKey, alias, reason) => updateTaskRoute(taskKey, alias, reason)} /><CatalogSection status={catalog} /><GuardrailSection status={guardrail} experiment={runningExperiment} /><PolicySection {...policyProps} /></div>}
        {activeSection === "playground" && <Playground dashboardProjectBase={dashboardProjectBase} profiles={playgroundProfiles(profiles)} defaultProfileId={profiles?.defaultProfileId ?? null} />}
        {activeSection === "evaluations" && <EvaluationSection shadow={shadow} config={summary.project.shadow} dashboardProjectBase={dashboardProjectBase} recentRequests={activity} />}
        {activeSection === "experiments" && <ExperimentSection {...experimentProps} />}
        {activeSection === "adaptive" && adaptive !== null && <AdaptiveSection key={adaptive.configUpdatedAt ?? "adaptive-default"} status={adaptive} poolServing={poolServing} busy={busy} error={errorScope === "adaptive" ? error : null} onPost={(path, body) => post(`/adaptive${path}`, body, "adaptive")} />}
        {activeSection === "settings" && (
          <SettingsSection
            key={intent.nonce}
            initialTab={intent.settingsTab}
            summary={summary}
            credits={credits}
            apiBase={DEFAULT_API_BASE}
            session={session}
            audit={summary.audit}
            apiKeys={apiKeys}
            providerRouting={providerRouting}
            createdKey={createdKey}
            onDismissCreatedKey={() => setCreatedKey(null)}
            onCreateKey={createApiKey}
            onRevokeKey={revokeApiKey}
            onUpdateProviderRouting={updateProviderRouting}
            onUpdateDefaultPool={updateDefaultPool}
          />
        )}
      </main>
    </div>
  );
}

const CONSOLE_SECTIONS: readonly ConsoleSection[] = ["overview", "activity", "routing", "playground", "evaluations", "experiments", "adaptive", "settings"];
const SECTION_SLUGS: Record<ConsoleSection, string> = {
  overview: "overview", activity: "requests", routing: "routing", playground: "playground", evaluations: "evals", experiments: "experiments", adaptive: "learning", settings: "settings",
};

/** Selectable `router.profile` ids: custom profiles plus built-ins a custom profile does not shadow. */
function playgroundProfiles(profiles: RoutingProfilesResponse | null): PlaygroundProfileOption[] | null {
  if (profiles === null) return null;
  const custom = profiles.profiles.map((row) => ({ id: row.profileId, detail: `${row.modelPool} · ${row.providerPool.join(" → ")}` }));
  const builtIns = profiles.builtIns
    .filter((row) => !row.shadowedByCustom)
    .map((row) => ({ id: row.id, detail: `${row.modelPool} · ${row.providerPool.join(" → ")} (built-in)` }));
  return [...custom, ...builtIns];
}

function sectionFromSlug(slug: string): ConsoleSection | null {
  return CONSOLE_SECTIONS.find((section) => SECTION_SLUGS[section] === slug) ?? null;
}

/** One-shot navigation intent from Overview actions; `nonce` remounts the target section. */
interface NavIntent {
  nonce: number;
  focus?: "title" | "detail";
  activityView?: ActivityView;
  requestId?: string;
  settingsTab?: SettingsTab;
}

function BaseUrlButton({ value }: { value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      type="button"
      className="btn btn-small base-url"
      aria-label={`Copy base URL ${value}`}
      onClick={() => {
        navigator.clipboard.writeText(value).then(() => setState("copied"), () => setState("failed")).finally(() => window.setTimeout(() => setState("idle"), 1500));
      }}
    >
      <code>{value.replace(/^https?:\/\//, "")}</code>
      <span className="base-url-state" aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}</span>
    </button>
  );
}

function MetricCard({ label, value, detail, tone }: { label: string; value: string; detail: string; tone: "blue" | "green" | "amber" | "slate" }) {
  return <article className={`metric-card ${tone}`}><span>{label}</span><strong className="ctl-nums">{value}</strong><small>{detail}</small></article>;
}

function ActivitySection({ rows, busy, onRefresh, initialView = "requests", initialSelectedId = null }: { rows: ActivityRow[]; busy: boolean; onRefresh: () => void; initialView?: ActivityView; initialSelectedId?: string | null }) {
  const [query, setQuery] = useState("");
  const [outcome, setOutcome] = useState<"all" | "success" | "error" | "cancelled">("all");
  const [model, setModel] = useState("all");
  const [mode, setMode] = useState("all");
  const [view, setView] = useState<ActivityView>(initialView);
  const [range, setRange] = useState<ActivityRange>("all");
  const [rangeAnchor, setRangeAnchor] = useState(() => Date.now());
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId);
  const models = useMemo(() => [...new Set(rows.map((row) => row.modelAlias))].sort(), [rows]);
  const modes = useMemo(() => [...new Set(rows.map((row) => row.mode ?? "static"))].sort(), [rows]);
  const rangeRows = useMemo(() => {
    const duration = range === "hour" ? 60 * 60 * 1000 : range === "day" ? 24 * 60 * 60 * 1000 : null;
    return duration === null ? rows : rows.filter((row) => row.createdAt >= rangeAnchor - duration);
  }, [range, rangeAnchor, rows]);
  const viewRows = useMemo(() => rangeRows.filter((row) => {
    if (view === "errors") return outcomeLabel(row) !== "success";
    if (view === "fallbacks") return row.fallbackCount > 0;
    return true;
  }), [rangeRows, view]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return viewRows.filter((row) => {
      const matchesQuery = needle.length === 0 || [row.requestId, row.modelAlias, row.reason, row.taskClass ?? "", row.taskSubtype ?? "", row.errorCode ?? ""].some((value) => value.toLowerCase().includes(needle));
      return matchesQuery && (outcome === "all" || outcomeLabel(row) === outcome) && (model === "all" || row.modelAlias === model) && (mode === "all" || (row.mode ?? "static") === mode);
    });
  }, [mode, model, outcome, query, viewRows]);
  const selectedIndex = filtered.findIndex((row) => row.id === selectedId);
  const selected = selectedIndex < 0 ? null : filtered[selectedIndex];
  const maxDuration = Math.max(1, ...filtered.map((row) => row.durationMs));
  const success = filtered.filter((row) => outcomeLabel(row) === "success").length;
  const totalCost = filtered.reduce((sum, row) => sum + activityCost(row), 0);
  const errors = rangeRows.filter((row) => outcomeLabel(row) !== "success").length;
  const fallbacks = rangeRows.filter((row) => row.fallbackCount > 0).length;
  const providerSamples = new Map<string, number[]>();
  for (const row of rangeRows) {
    if (row.providerName === null || row.upstreamTtftMs === null) continue;
    const key = `${row.modelAlias} · ${row.providerName}`;
    providerSamples.set(key, [...(providerSamples.get(key) ?? []), row.upstreamTtftMs]);
  }
  const providers = [...providerSamples.entries()]
    .map(([name, times]) => {
      const sorted = [...times].sort((a, b) => a - b);
      return { name, count: times.length, p90: sorted[Math.ceil(sorted.length * 0.9) - 1] ?? 0 };
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  return (
    <div className="page-stack activity-page">
      <section className="metric-grid" aria-label="Filtered activity summary">
        <MetricCard label="Requests" value={String(filtered.length)} detail="current filtered view" tone="blue" />
        <MetricCard label="Request success" value={filtered.length === 0 ? "—" : `${((success / filtered.length) * 100).toFixed(1)}%`} detail={`${filtered.length - success} transport failures · not answer quality`} tone="green" />
        <MetricCard label="Fallbacks" value={String(filtered.filter((row) => row.fallbackCount > 0).length)} detail="requests with retry" tone="amber" />
        <MetricCard label="Generation cost" value={formatCost(totalCost)} detail="provider amount when available · Jev excluded" tone="slate" />
      </section>
      <section className="surface-card" aria-label="Observed provider latency">
        <div className="section-heading"><div><p className="eyebrow">Provider endpoints</p><h2 className="ctl-h2">Observed first token</h2><p className="section-copy">Latest {rangeRows.length} requests; only rows reporting both provider and upstream first token are included. Samples below 20 are directional only.</p></div></div>
        {providers.length === 0 ? <div className="empty-state"><strong>No provider timing yet</strong><span>Send a streaming request, then refresh activity to compare endpoints.</span></div> : <div className="table-scroll"><table className="ctl-table"><caption>Reported provider timing in the selected date range</caption><thead><tr><th scope="col">Model · provider</th><th scope="col">Samples</th><th scope="col">p90 upstream TTFT</th></tr></thead><tbody className="ctl-nums">{providers.map((item) => <tr key={item.name}><th scope="row">{item.name}</th><td>{item.count}{item.count < 20 ? " · limited" : ""}</td><td>{formatDuration(item.p90)}</td></tr>)}</tbody></table></div>}
      </section>

      <section className="surface-card activity-surface">
        <div className="section-heading activity-heading">
          <div><p className="eyebrow">Observability</p><h2 className="ctl-h2">Request activity</h2><p className="section-copy">Routing metadata only. Prompts and completions are not retained.</p></div>
          <button type="button" className="btn btn-with-icon" disabled={busy} onClick={() => { setRangeAnchor(Date.now()); onRefresh(); }}><RouterIcon name="refresh" size={16} />{busy ? "Refreshing…" : "Refresh"}</button>
        </div>
        <div className="activity-toolbar">
          <nav className="activity-tabs" aria-label="Activity views">
            <button type="button" className={view === "requests" ? "active" : undefined} aria-current={view === "requests" ? "page" : undefined} onClick={() => setView("requests")}>Requests <span className="ctl-nums">{rangeRows.length}</span></button>
            <button type="button" className={view === "errors" ? "active" : undefined} aria-current={view === "errors" ? "page" : undefined} onClick={() => setView("errors")}>Errors <span className="ctl-nums">{errors}</span></button>
            <button type="button" className={view === "fallbacks" ? "active" : undefined} aria-current={view === "fallbacks" ? "page" : undefined} onClick={() => setView("fallbacks")}>Fallbacks <span className="ctl-nums">{fallbacks}</span></button>
          </nav>
          <label className="range-select" htmlFor="activity-range"><span>Date range</span><select id="activity-range" value={range} onChange={(event) => setRange(event.target.value as ActivityRange)}><option value="all">Latest 100</option><option value="hour">Past hour</option><option value="day">Past 24 hours</option></select></label>
        </div>
        <div className="activity-chart" aria-label="End-to-end latency of the latest requests">
          {filtered.length === 0 ? <span className="chart-empty">No data for these filters</span> : filtered.slice(0, 24).reverse().map((row) => (
            <button type="button" aria-label={`Open ${row.modelAlias} request, ${formatDuration(row.durationMs)}`} key={row.id} className={`chart-bar ${outcomeLabel(row)}${row.id === selectedId ? " selected" : ""}`} style={{ height: `${Math.max(8, Math.round((row.durationMs / maxDuration) * 100))}%` }} title={`${row.modelAlias}: ${formatDuration(row.durationMs)}`} onClick={() => setSelectedId(row.id)} />
          ))}
        </div>
        <div className="filter-bar">
          <div className="search-field"><RouterIcon name="search" size={16} /><label className="sr-only" htmlFor="activity-search">Search activity</label><input id="activity-search" type="search" placeholder="Search request ID, model, reason…" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
          <label htmlFor="activity-outcome"><span className="sr-only">Outcome</span><select id="activity-outcome" value={outcome} onChange={(event) => setOutcome(event.target.value as typeof outcome)}><option value="all">All outcomes</option><option value="success">Success</option><option value="error">Error</option><option value="cancelled">Cancelled</option></select></label>
          <label htmlFor="activity-model"><span className="sr-only">Model</span><select id="activity-model" value={model} onChange={(event) => setModel(event.target.value)}><option value="all">All models</option>{models.map((item) => <option key={item}>{item}</option>)}</select></label>
          <label htmlFor="activity-mode"><span className="sr-only">Mode</span><select id="activity-mode" value={mode} onChange={(event) => setMode(event.target.value)}><option value="all">All modes</option>{modes.map((item) => <option key={item}>{item}</option>)}</select></label>
        </div>

        <div className={`activity-layout${selected === null ? "" : " with-detail"}`}>
          <div className="table-scroll">
            <table className="activity-table">
              <caption className="sr-only">Router requests matching the current filters</caption>
              <thead><tr><th scope="col">Time</th><th scope="col">Model</th><th scope="col">Provider</th><th scope="col">Result</th><th scope="col">TTFT / total</th><th scope="col">Cost</th><th scope="col">Tokens</th><th scope="col">Decision</th><th scope="col"><span className="sr-only">Open</span></th></tr></thead>
              <tbody className="ctl-nums">
                {filtered.map((row) => (
                  <tr key={row.id} className={row.id === selectedId ? "selected" : undefined} aria-selected={row.id === selectedId}>
                    <td><button type="button" className="row-link" onClick={() => setSelectedId(row.id)}>{formatTime(row.createdAt)}</button><small>{row.requestId}</small></td>
                    <td><strong>{row.modelAlias}</strong><small>{(row.taskSubtype ?? row.taskClass ?? "unclassified").replaceAll("-", " ")}{row.complexityScore === null ? "" : ` · ${row.complexityScore.toFixed(2)}`}</small></td>
                    <td>{row.providerName ?? "unreported"}<small>{row.mode ?? "static"} · {row.pool ?? "all"} pool</small></td>
                    <td><span className={`status-chip ${outcomeLabel(row)}`}><span aria-hidden="true" />{row.status}</span></td>
                    <td>{row.upstreamTtftMs !== null ? formatDuration(row.upstreamTtftMs) : row.openrouterLatencyMs !== null ? formatDuration(row.openrouterLatencyMs) : "—"}<small>{formatDuration(row.durationMs)} end-to-end</small></td>
                    <td>{formatCost(activityCost(row))}<small>{row.costKind === "provider_reported" ? "reported" : "estimated"}</small></td>
                    <td>{row.inputTokens === null && row.outputTokens === null ? "—" : `${row.inputTokens ?? 0} → ${row.outputTokens ?? 0}`}<small>{row.cacheReadTokens ? `${row.cacheReadTokens} cached` : row.finishReason ?? ""}</small></td>
                    <td>{row.fallbackCount > 0 ? `${row.attempts} attempts` : row.reason.replaceAll("_", " ")}</td>
                    <td><button type="button" className="table-open-button" aria-label={`Open request ${row.requestId}`} onClick={() => setSelectedId(row.id)}><RouterIcon name="chevron" size={15} /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {filtered.length === 0 && <div className="empty-state"><strong>No matching requests</strong><span>Clear or widen the filters to see activity.</span><button type="button" className="text-button" onClick={() => { setQuery(""); setOutcome("all"); setModel("all"); setMode("all"); }}>Clear filters</button></div>}
          </div>
          {selected !== null && <ActivityDetail row={selected} position={selectedIndex + 1} total={filtered.length} onClose={() => setSelectedId(null)} onPrevious={selectedIndex > 0 ? () => setSelectedId(filtered[selectedIndex - 1].id) : undefined} onNext={selectedIndex < filtered.length - 1 ? () => setSelectedId(filtered[selectedIndex + 1].id) : undefined} />}
        </div>
      </section>
    </div>
  );
}

function ActivityDetail({ row, position, total, onClose, onPrevious, onNext }: { row: ActivityRow; position: number; total: number; onClose: () => void; onPrevious?: () => void; onNext?: () => void }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "error">("idle");
  async function copyRequestId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(row.requestId);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("error");
    }
  }
  return (
    <aside className="activity-detail" tabIndex={-1} aria-label={`Request ${row.requestId} details`}>
      <div className="detail-topbar"><span className="ctl-nums">{position} of {total}</span><div><button type="button" className="icon-btn compact" aria-label="Previous request" disabled={onPrevious === undefined} onClick={onPrevious}><RouterIcon name="previous" size={16} /></button><button type="button" className="icon-btn compact" aria-label="Next request" disabled={onNext === undefined} onClick={onNext}><RouterIcon name="next" size={16} /></button><button type="button" className="icon-btn compact" aria-label="Close request details" onClick={onClose}><RouterIcon name="close" size={17} /></button></div></div>
      <div className="detail-header"><div><p className="eyebrow">Request details</p><h2>{row.modelAlias}</h2><div className="request-id-line"><code>{row.requestId}</code><button type="button" className="copy-button" aria-label="Copy request ID" onClick={() => void copyRequestId()}>{copyStatus === "copied" ? <RouterIcon name="check" size={14} /> : <RouterIcon name="copy" size={14} />}{copyStatus === "copied" ? "Copied" : "Copy"}</button></div>{copyStatus === "error" && <small role="alert" className="inline-error">Could not copy the request ID.</small>}</div></div>
      <div className="detail-metrics">
        <div><span>End-to-end</span><strong className="ctl-nums">{formatDuration(row.durationMs)}</strong></div>
        <div><span>{row.costKind === "provider_reported" ? "Reported cost" : "Est. cost"}</span><strong className="ctl-nums">{formatCost(activityCost(row))}</strong></div>
        <div><span>Attempts</span><strong className="ctl-nums">{row.attempts}</strong></div>
        <div><span>Outcome</span><strong className={outcomeLabel(row)}>{outcomeLabel(row)}</strong></div>
        <div><span>Upstream TTFT</span><strong className="ctl-nums">{row.upstreamTtftMs === null ? "—" : formatDuration(row.upstreamTtftMs)}</strong></div>
        <div><span>Tokens</span><strong className="ctl-nums">{row.inputTokens === null && row.outputTokens === null ? "—" : `${row.inputTokens ?? 0} → ${row.outputTokens ?? 0}`}</strong></div>
        <div><span>Complexity</span><strong className="ctl-nums">{row.complexityScore === null ? "—" : `${row.complexityScore.toFixed(2)} · ${row.complexityScore <= 0.35 ? "efficient" : row.complexityScore >= 0.75 ? "frontier" : "balanced"}`}</strong></div>
      </div>
      <section className="detail-section"><h3>Latency boundaries</h3><div className="latency-breakdown ctl-nums"><div><span>Smart Router decision</span><strong>{row.routerDecisionMs === null ? "—" : formatDuration(row.routerDecisionMs)}</strong><small>Request received → selected upstream dispatch</small></div><div><span>Gateway + OpenRouter headers</span><strong>{row.upstreamHeadersMs === null ? "—" : formatDuration(row.upstreamHeadersMs)}</strong><small>Dispatch → upstream response headers</small></div><div><span>OpenRouter latency</span><strong>{row.openrouterLatencyMs === null ? "—" : formatDuration(row.openrouterLatencyMs)}</strong><small>Provider-reported generation record</small></div><div><span>OpenRouter generation</span><strong>{row.openrouterGenerationMs === null ? "—" : formatDuration(row.openrouterGenerationMs)}</strong><small>Provider-reported generation time</small></div></div><p className="measurement-note">These values use different clocks and are shown side by side. They are not subtracted to fabricate gateway overhead.</p></section>
      <section className="detail-section"><h3>Route timeline</h3><div className="timeline"><div><span className="timeline-dot" /><p><strong>Smart Router model decision</strong><small>{row.mode ?? "static"} · {row.reason.replaceAll("_", " ")} · {row.routerDecisionMs === null ? "timing unavailable" : formatDuration(row.routerDecisionMs)}</small></p></div><div><span className="timeline-dot" /><p><strong>OpenRouter provider strategy</strong><small>{(row.providerRoutingMode ?? "balanced").replaceAll("_", " ")} · selected {row.providerName ?? "provider unreported"}</small></p></div>{(row.attemptTimeline ?? []).map((attempt, index) => <div key={`${attempt.alias}-${index}`}><span className={`timeline-dot ${attempt.errorCode === undefined ? "success" : "warning"}`} /><p><strong>{attempt.alias}</strong><small>{attempt.upstreamModel} · HTTP {attempt.status ?? "none"} · headers in {formatDuration(attempt.durationMs)}{attempt.errorCode ? ` · ${attempt.errorCode}` : ""}</small></p></div>)}<div><span className={`timeline-dot ${outcomeLabel(row)}`} /><p><strong>Generation {row.streamOutcome ?? outcomeLabel(row)}</strong><small>{formatDuration(row.durationMs)} end-to-end · client HTTP {row.status}</small></p></div></div></section>
      <section className="detail-section"><h3>Routing metadata</h3><dl className="detail-list ctl-nums"><div><dt>Provider</dt><dd>{row.providerName ?? "unreported"}</dd></div><div><dt>Provider strategy</dt><dd>{row.providerRoutingMode?.replaceAll("_", " ") ?? "balanced"}</dd></div><div><dt>OpenRouter router</dt><dd>{row.openrouterRouter ?? "—"}</dd></div><div><dt>OpenRouter fetches</dt><dd>{row.openrouterNumFetches ?? "—"}</dd></div><div><dt>Service tier</dt><dd>{row.openrouterServiceTier ?? "—"}</dd></div><div><dt>Upstream model</dt><dd>{row.upstreamModel ?? "—"}</dd></div><div><dt>Upstream ID</dt><dd>{row.openrouterUpstreamId ?? "—"}</dd></div><div><dt>Generation ID</dt><dd>{row.generationId ?? "—"}</dd></div><div><dt>Gateway log ID</dt><dd>{row.gatewayLogId ?? "—"}</dd></div><div><dt>Finish reason</dt><dd>{row.finishReason ?? "—"}</dd></div><div><dt>Reasoning tokens</dt><dd>{row.reasoningTokens ?? "—"}</dd></div><div><dt>Cache-read tokens</dt><dd>{row.cacheReadTokens ?? "—"}</dd></div><div><dt>Moderation latency</dt><dd>{row.openrouterModerationMs === null ? "—" : formatDuration(row.openrouterModerationMs)}</dd></div><div><dt>Policy</dt><dd>{row.policyVersion}</dd></div><div><dt>Policy source</dt><dd>{row.policySource ?? "—"}</dd></div><div><dt>Task family</dt><dd>{row.taskClass ?? "—"}</dd></div><div><dt>Task subtype</dt><dd>{row.taskSubtype?.replaceAll("-", " ") ?? "—"}</dd></div><div><dt>Classifier</dt><dd>{row.classifierSource === null ? "—" : `${row.classifierSource} · ${row.classifierConfidence === null ? "confidence unavailable" : `${Math.round(row.classifierConfidence * 100)}% confidence`}`}</dd></div><div><dt>Risk</dt><dd>{row.riskClass ?? "—"}</dd></div><div><dt>Cache</dt><dd>{row.cacheStatus}</dd></div><div><dt>Affinity</dt><dd>{row.affinity ?? "—"}</dd></div><div><dt>API key</dt><dd>{row.keyPseudonym}</dd></div><div><dt>Experiment</dt><dd>{row.experimentId === null ? "none" : `${row.experimentId} · ${row.cohort}`}</dd></div><div><dt>Adaptive</dt><dd>{row.adaptiveRunId === null ? "none" : `${row.adaptiveRunId} · ${row.adaptiveCohort}`}</dd></div></dl></section>
      <section className="detail-section privacy-section"><h3>Prompt & completion</h3><p>Not retained. Content capture is off by design, so operators can inspect routing without storing user data.</p></section>
      <details className="detail-disclosure"><summary>Raw event JSON</summary><pre>{JSON.stringify(row, null, 2)}</pre></details>
    </aside>
  );
}

function PoolDefaultSettings({ current, audit, onUpdate }: { current: ModelPool; audit: Summary["poolAudit"]; onUpdate: (pool: ModelPool, reason: string) => Promise<void> }) {
  const [pool, setPool] = useState<ModelPool>(current);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  return <section className="surface-card settings-panel" aria-labelledby="default-pool-heading">
    <h3 id="default-pool-heading">Default model pool</h3>
    <p>Used when an API request omits <code>router.pool</code>. Callers can select another permitted pool per request.</p>
    <form className="ctl-form" onSubmit={(event) => {
      event.preventDefault(); setBusy(true); setMessage(null);
      void onUpdate(pool, reason).then(() => { setReason(""); setMessage({ error: false, text: "Project default saved." }); })
        .catch((error: unknown) => setMessage({ error: true, text: error instanceof Error ? error.message : "Could not save default pool." }))
        .finally(() => setBusy(false));
    }}>
      <div className="ctl-field"><label htmlFor="project-default-pool">Model pool</label><select id="project-default-pool" value={pool} onChange={(event) => setPool(event.target.value as ModelPool)}><option value="all">All permitted models</option>{Object.entries(MODEL_POOLS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}</select></div>
      <div className="ctl-field"><label htmlFor="pool-change-reason">Audit reason</label><input id="pool-change-reason" value={reason} minLength={1} maxLength={280} onChange={(event) => setReason(event.target.value)} required /></div>
      {message !== null && <p className={message.error ? "ctl-error" : "ctl-notice"} role={message.error ? "alert" : "status"}>{message.text}</p>}
      <button type="submit" className="btn btn-primary" disabled={busy || pool === current || reason.trim() === ""}>{busy ? "Saving…" : "Save default pool"}</button>
    </form>
    {audit.length > 0 && <p className="section-copy">Last change: {audit[0].oldPool} → {audit[0].newPool} · {audit[0].reason}</p>}
  </section>;
}

function SettingsSection({ initialTab = "general", summary, apiBase, session, audit, apiKeys, providerRouting, credits, createdKey, onDismissCreatedKey, onCreateKey, onRevokeKey, onUpdateProviderRouting, onUpdateDefaultPool }: { initialTab?: SettingsTab; summary: Summary; apiBase: string; session: DashboardSession | null; audit: AuditRow[]; apiKeys: ApiKeyMeta[]; providerRouting: ProviderRoutingSummary | null; credits: CreditsStatus | null; createdKey: string | null; onDismissCreatedKey: () => void; onCreateKey: (role: ApiKeyMeta["role"], reason: string) => Promise<void>; onRevokeKey: (id: string, reason: string) => Promise<void>; onUpdateProviderRouting: (config: ProviderRoutingSummary["config"], reason: string) => Promise<void>; onUpdateDefaultPool: (pool: ModelPool, reason: string) => Promise<void> }) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [keyRole, setKeyRole] = useState<ApiKeyMeta["role"]>("inference");
  const [keyReason, setKeyReason] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const settingsNavigation: { id: SettingsTab; label: string; description: string; icon: RouterIconName }[] = [
    { id: "general", label: "General", description: "Project and connection", icon: "project" },
    { id: "connect", label: "Connect an agent", description: "Copy a ready preset", icon: "code" },
    { id: "security", label: "Security", description: "Identity and authorization", icon: "lock" },
    { id: "providers", label: "Providers", description: providerRouting === null ? "Loading strategy" : providerRouting.config.mode.replaceAll("_", " "), icon: "routing" },
    { id: "privacy", label: "Privacy", description: "Capture and retention", icon: "lock" },
    { id: "api", label: "API & clients", description: "Endpoints and examples", icon: "code" },
    { id: "keys", label: "API keys", description: `${apiKeys.filter((key) => key.status === "active").length} active keys`, icon: "lock" },
    { id: "audit", label: "Audit log", description: `${audit.length} recorded changes`, icon: "audit" },
  ];
  return (
    <div className="page-stack settings-page">
      {tab === "general" && <PoolDefaultSettings current={summary.project.defaultPool} audit={summary.poolAudit} onUpdate={onUpdateDefaultPool} />}
      <section className="surface-card settings-card">
        <div className="section-heading"><div><p className="eyebrow">Project configuration</p><h2 className="ctl-h2">Control plane preferences</h2><p className="section-copy">Connection, data handling, API endpoints, and audited changes in one place.</p></div></div>
        <div className="settings-layout">
          <nav className="settings-tabs" aria-label="Settings sections">
            {settingsNavigation.map((item) => <button type="button" aria-label={item.label} key={item.id} className={tab === item.id ? "active" : undefined} aria-current={tab === item.id ? "page" : undefined} onClick={() => setTab(item.id)}><RouterIcon name={item.icon} size={17} /><span><strong>{item.label}</strong><small>{item.description}</small></span><RouterIcon className="settings-chevron" name="chevron" size={15} /></button>)}
          </nav>
          {tab === "general" && <div className="settings-panel"><SettingsPaneHeader title="General" description="Project identity, runtime defaults, and the active Access session." /><dl className="settings-list"><div><dt>Project ID<span>Organization-scoped project</span></dt><dd><code>{summary.project.id}</code></dd></div><div><dt>Organization<span>Your active workspace</span></dt><dd>{session?.organizations.find((organization) => organization.projects.some((project) => project.id === summary.project.id))?.name ?? "Organization"}</dd></div><div><dt>Environment<span>Current router environment</span></dt><dd><span className="status-chip success"><span aria-hidden="true" />{summary.project.environment}</span></dd></div><div><dt>Default mode<span>Used when callers select the project default</span></dt><dd><code>{summary.project.defaultMode}</code></dd></div><div><dt>Project status<span>Whether new inference traffic is accepted</span></dt><dd><span className={`status-chip ${summary.project.status === "active" ? "success" : "error"}`}><span aria-hidden="true" />{summary.project.status}</span></dd></div></dl><section className="danger-zone"><div><strong>Sign out</strong><p>End this Cloudflare Access session on this device. Cloud resources stay online.</p></div><a className="btn btn-danger" href="/cdn-cgi/access/logout">Sign out</a></section></div>}
          {tab === "connect" && <div className="settings-panel"><AgentSetup apiBase={apiBase} onOpenKeys={() => setTab("keys")} /></div>}
          {tab === "security" && <div className="settings-panel"><SettingsPaneHeader title="Security" description="Person identity and organization membership protect the console without blocking machine inference clients." /><dl className="settings-list"><div><dt>Signed-in user<span>Verified by Cloudflare Access</span></dt><dd>{session?.user.email ?? "Verified user"}</dd></div><div><dt>Human identity<span>Dashboard perimeter</span></dt><dd><span className="status-chip success"><span aria-hidden="true" />Cloudflare Access</span></dd></div><div><dt>Project authorization<span>Admin operations</span></dt><dd>Organization membership</dd></div><div><dt>Browser secrets<span>Admin credential storage</span></dt><dd>None</dd></div><div><dt>Inference API<span>Agent and IDE clients</span></dt><dd>API key protected</dd></div><div><dt>Infrastructure<span>Application and policies</span></dt><dd>Terraform managed</dd></div></dl><div className="settings-note"><RouterIcon name="lock" size={17} /><span><strong>Identity-aware authorization</strong>Access authenticates the person. D1 membership scopes each project action and records a user pseudonym in audit events.</span></div></div>}
          {tab === "providers" && <div className="settings-panel"><ProviderLanesSettings credits={credits} /><ProviderRoutingSettings key={providerRouting?.updatedAt ?? "provider-default"} status={providerRouting} onUpdate={onUpdateProviderRouting} /></div>}
          {tab === "privacy" && <div className="settings-panel"><SettingsPaneHeader title="Privacy & retention" description="Exactly what this console stores, estimates, and deliberately leaves out." /><div className="privacy-grid"><article><span className="privacy-icon"><RouterIcon name="lock" /></span><strong>Content capture</strong><span className="status-chip success"><span aria-hidden="true" />Off</span><p>Prompts, completions, credentials, and provider bodies are not stored in the activity ledger.</p></article><article><span className="privacy-icon"><RouterIcon name="project" /></span><strong>Identity</strong><span className="subtle-chip">Pseudonymized</span><p>Activity responses replace internal key IDs with deterministic pseudonyms.</p></article><article><span className="privacy-icon"><RouterIcon name="activity" /></span><strong>Cost data</strong><span className="subtle-chip">Provenance</span><p>Provider-reported cost is used when present; otherwise the UI labels the catalog estimate.</p></article></div><div className="settings-note"><RouterIcon name="check" size={17} /><span><strong>Safe for routing diagnostics</strong>Operators can compare models, errors, latency, and cost without exposing conversation content.</span></div></div>}
          {tab === "api" && <div className="settings-panel"><SettingsPaneHeader title="API & clients" description="Use one OpenAI-compatible base URL from Claude Code, Codex, Cursor, OpenCode, Zed, or your own agents." /><div className="endpoint-grid"><CopyField label="OpenAI base URL" value={`${apiBase}/v1`} /><CopyField label="Chat completions" value={`${apiBase}/v1/chat/completions`} method="POST" /><CopyField label="Responses" value={`${apiBase}/v1/responses`} method="POST" /><CopyField label="Models" value={`${apiBase}/v1/models`} method="GET" /><CopyField label="Activity" value={`${apiBase}/v1/admin/activity`} method="GET" /></div><CommandExamples apiBase={apiBase} /></div>}
          {tab === "keys" && <div className="settings-panel"><SettingsPaneHeader title="API keys" description="Create role-scoped credentials and revoke old keys. Secret material is shown once and never stored by this console." />{createdKey !== null && <section className="danger-zone"><div><strong>Copy this key now</strong><p>It cannot be recovered after dismissal.</p><CopyField label="New API key" value={createdKey} /></div><button type="button" className="btn" onClick={onDismissCreatedKey}>I saved it</button></section>}<div className="table-scroll"><table className="ctl-table"><caption>Project API keys</caption><thead><tr><th scope="col">Prefix</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Action</th></tr></thead><tbody className="ctl-nums">{apiKeys.map((key) => <tr key={key.id}><th scope="row"><code>asr_{key.prefix}_…</code>{key.current && <small>Current browser key</small>}</th><td>{key.role}</td><td><span className={`status-chip ${key.status === "active" ? "success" : "error"}`}><span aria-hidden="true" />{key.status}</span></td><td>{formatTime(key.createdAt)}</td><td>{key.lastUsedAt === null ? "Never" : formatTime(key.lastUsedAt)}</td><td>{key.status === "active" && !key.current && <button type="button" className="btn btn-danger" disabled={keyBusy || keyReason.trim() === ""} onClick={() => { setKeyBusy(true); setKeyError(null); void onRevokeKey(key.id, keyReason).catch((error: unknown) => setKeyError(error instanceof Error ? error.message : "revocation failed")).finally(() => setKeyBusy(false)); }}>Revoke</button>}</td></tr>)}</tbody></table></div><form className="ctl-form" onSubmit={(event) => { event.preventDefault(); setKeyBusy(true); setKeyError(null); void onCreateKey(keyRole, keyReason).then(() => setKeyReason("")).catch((error: unknown) => setKeyError(error instanceof Error ? error.message : "key creation failed")).finally(() => setKeyBusy(false)); }}><h3 className="ctl-h3">Create a role-scoped key</h3><div className="ctl-field"><label htmlFor="key-role">Role</label><select id="key-role" value={keyRole} onChange={(event) => setKeyRole(event.target.value as ApiKeyMeta["role"])}><option value="inference">Inference</option><option value="feedback">Feedback</option><option value="admin">Admin</option></select></div><div className="ctl-field"><label htmlFor="key-reason">Audit reason</label><input id="key-reason" value={keyReason} minLength={1} maxLength={280} onChange={(event) => setKeyReason(event.target.value)} required /></div>{keyError !== null && <p className="ctl-error" role="alert">{keyError}</p>}<button type="submit" className="btn btn-primary" disabled={keyBusy}>{keyBusy ? "Applying…" : "Create key"}</button></form></div>}
          {tab === "audit" && <div className="settings-panel"><SettingsPaneHeader title="Audit log" description="Who changed routing behavior, what changed, and why." /><AuditSection audit={audit} apiBase={apiBase} /></div>}
        </div>
      </section>
    </div>
  );
}

function SettingsPaneHeader({ title, description }: { title: string; description: string }) {
  return <header className="settings-pane-header"><h3>{title}</h3><p>{description}</p></header>;
}

function ProviderLanesSettings({ credits }: { credits: CreditsStatus | null }) {
  const lanes = buildWalletRows(credits);
  const decision = credits?.decisionModel;
  return (
    <div className="settings-panel">
      <SettingsPaneHeader title="Provider lanes & wallet" description="Direct provider keys are Worker secrets — this surface shows presence and wallet numbers only, never credentials." />
      <div className="table-scroll">
        <table className="ctl-table">
          <caption>Provider lanes, credentials, and quota visibility</caption>
          <thead><tr><th scope="col">Lane</th><th scope="col">Credential</th><th scope="col">Status</th><th scope="col">Quota / spend</th></tr></thead>
          <tbody className="ctl-nums">
            {lanes.map((lane) => (
              <tr key={lane.id}>
                <th scope="row"><strong>{lane.label}</strong><small>{lane.detail}</small></th>
                <td><span className={`status-chip ${lane.configured ? "success" : "muted"}`}><span aria-hidden="true" />{lane.configured ? "configured" : "not configured"}</span></td>
                <td><span className={`status-chip ${lane.tone === "ok" ? "success" : lane.tone === "low" ? "cancelled" : "error"}`}><span aria-hidden="true" />{lane.tone}</span></td>
                <td>{lane.configured ? <>{lane.primary}<small>{lane.secondary}</small></> : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <dl className="settings-list">
        <div><dt>Direct lanes<span>ROUTER_DIRECT_LANES</span></dt><dd>{credits?.directLanesEnabled === true ? "Auto (direct when a key exists)" : "Off (OpenRouter only)"}</dd></div>
        <div><dt>Wallet snapshot<span>60s cache, stale-safe</span></dt><dd>{typeof credits?.fetchedAtMs === "number" ? formatTime(credits.fetchedAtMs) : "—"}</dd></div>
        <div><dt>Decision model<span>Auto classification for unannotated traffic</span></dt><dd>{decision === undefined || decision === null ? "—" : decision.enabled ? `On (${decision.projects.length === 0 ? "no projects opted in" : `${decision.projects.length} project(s)`})` : "Off"}</dd></div>
      </dl>
      <div className="settings-note"><RouterIcon name="lock" size={17} /><span><strong>BYOK without exposure</strong><code>wrangler secret put OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code>, <code>MISTRAL_API_KEY</code>, or <code>ZAI_CODING_PLAN_API_KEY</code> enables the matching lane. Keys never enter D1, KV, the browser, or logs; a direct-lane failure falls back to OpenRouter for the same model. OpenAI trailing spend needs an <strong>Admin</strong> secret key. Anthropic has no public balance API — check the Claude Console for credits.</span></div>
    </div>
  );
}

const PROVIDER_STRATEGIES: Array<{ mode: ProviderRoutingMode; label: string; description: string }> = [
  { mode: "balanced", label: "Balanced", description: "OpenRouter balances healthy endpoints with a price bias and provider fallbacks." },
  { mode: "lowest_cost", label: "Lowest cost", description: "Strictly sort provider endpoints by price. OpenRouter load balancing is disabled." },
  { mode: "fastest_ttft", label: "Fastest response", description: "Sort by lowest time to first token using OpenRouter's rolling provider metrics." },
  { mode: "highest_throughput", label: "Highest throughput", description: "Sort by output tokens per second for long generations and coding tasks." },
  { mode: "pinned", label: "Static provider", description: "Use one exact provider endpoint with no provider fallback. Best for fair benchmarks." },
];

function ProviderRoutingSettings({ status, onUpdate }: { status: ProviderRoutingSummary | null; onUpdate: (config: ProviderRoutingSummary["config"], reason: string) => Promise<void> }) {
  const [config, setConfig] = useState<ProviderRoutingSummary["config"] | null>(status?.config ?? null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  if (config === null) return <div className="empty-state"><strong>Provider strategy unavailable</strong><span>Refresh the project connection and try again.</span></div>;
  return (
    <>
      <SettingsPaneHeader title="Provider routing" description="Choose how OpenRouter selects the endpoint behind each model. The Smart Router still owns model selection, policy, budgets, and fallbacks." />
      <div className="latency-boundary-note"><RouterIcon name="activity" size={17} /><span><strong>Two routing layers are measured separately.</strong> Smart Router chooses the model. OpenRouter then chooses the provider endpoint using this strategy.</span></div>
      <form className="provider-settings-form" onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setMessage(null);
        void onUpdate(config, reason)
          .then(() => { setReason(""); setMessage({ tone: "success", text: "Provider strategy updated and audited." }); })
          .catch((error: unknown) => setMessage({ tone: "error", text: error instanceof Error ? error.message : "Provider strategy update failed." }))
          .finally(() => setBusy(false));
      }}>
        <fieldset className="strategy-grid">
          <legend>Endpoint strategy</legend>
          {PROVIDER_STRATEGIES.map((strategy) => <label htmlFor={`provider-strategy-${strategy.mode}`} key={strategy.mode} className={`strategy-option${config.mode === strategy.mode ? " selected" : ""}`}><input id={`provider-strategy-${strategy.mode}`} type="radio" name="provider-strategy" value={strategy.mode} checked={config.mode === strategy.mode} onChange={() => setConfig({ ...config, mode: strategy.mode, pinnedProvider: strategy.mode === "pinned" ? (config.pinnedProvider ?? "") : null, allowFallbacks: strategy.mode === "pinned" ? false : config.allowFallbacks })} /><span><strong>{strategy.label}</strong><small>{strategy.description}</small></span></label>)}
        </fieldset>
        {config.mode === "pinned" && <div className="ctl-field"><label htmlFor="pinned-provider">OpenRouter provider slug</label><input id="pinned-provider" value={config.pinnedProvider ?? ""} pattern="[A-Za-z0-9][A-Za-z0-9._:-]{0,127}" placeholder="parasail" onChange={(event) => setConfig({ ...config, pinnedProvider: event.target.value })} required /><small>Exact provider identifier. This disables provider fallback for reproducible testing.</small></div>}
        <fieldset className="provider-performance-grid" disabled={config.mode === "pinned"}>
          <legend>Soft performance floors</legend>
          <div className="ctl-field"><label htmlFor="provider-max-latency">Maximum preferred p90 TTFT</label><div className="input-suffix"><input id="provider-max-latency" type="number" min="0.1" max="60" step="0.1" value={config.preferredMaxLatencySeconds ?? ""} onChange={(event) => setConfig({ ...config, preferredMaxLatencySeconds: event.target.value === "" ? null : Number(event.target.value) })} /><span>seconds</span></div><small>Slower endpoints move behind healthy providers. They remain available as last-resort fallbacks.</small></div>
          <div className="ctl-field"><label htmlFor="provider-min-throughput">Minimum preferred p50 throughput</label><div className="input-suffix"><input id="provider-min-throughput" type="number" min="1" max="10000" step="1" value={config.preferredMinThroughput ?? ""} onChange={(event) => setConfig({ ...config, preferredMinThroughput: event.target.value === "" ? null : Number(event.target.value) })} /><span>tok/s</span></div><small>Below-target endpoints are deprioritized without making the request fail closed.</small></div>
        </fieldset>
        <div className="provider-policy-grid">
          <label htmlFor="provider-fallbacks" className="toggle-row"><input id="provider-fallbacks" type="checkbox" checked={config.allowFallbacks} disabled={config.mode === "pinned"} onChange={(event) => setConfig({ ...config, allowFallbacks: event.target.checked })} /><span><strong>Provider fallbacks</strong><small>Let OpenRouter try another provider endpoint when the first fails.</small></span></label>
          <label htmlFor="provider-zdr" className="toggle-row"><input id="provider-zdr" type="checkbox" checked={config.zdr} onChange={(event) => setConfig({ ...config, zdr: event.target.checked })} /><span><strong>Require zero data retention</strong><small>Only use endpoints marked ZDR. Availability may decrease.</small></span></label>
          <div className="ctl-field"><label htmlFor="provider-data-policy">Provider data policy</label><select id="provider-data-policy" value={config.dataCollection} onChange={(event) => setConfig({ ...config, dataCollection: event.target.value === "deny" ? "deny" : "allow" })}><option value="allow">Allow eligible providers</option><option value="deny">Exclude data-collecting providers</option></select></div>
        </div>
        <div className="ctl-field"><label htmlFor="provider-change-reason">Audit reason</label><input id="provider-change-reason" value={reason} minLength={1} maxLength={280} onChange={(event) => setReason(event.target.value)} placeholder="Why this endpoint strategy is changing" required /></div>
        {message !== null && <p className={message.tone === "success" ? "ctl-notice" : "ctl-error"} role={message.tone === "error" ? "alert" : "status"}>{message.text}</p>}
        <button type="submit" className="btn btn-primary" disabled={busy || (config.mode === "pinned" && !config.pinnedProvider)}>{busy ? "Saving…" : "Save provider strategy"}</button>
      </form>
      <div className="settings-note"><RouterIcon name="lock" size={17} /><span><strong>Server-owned policy</strong>Client-supplied <code>provider</code> fields are rejected. Secrets and provider preferences never enter the browser request body.</span></div>
      {status !== null && status.audit.length > 0 && <div className="provider-audit"><h4>Recent strategy changes</h4><ul>{status.audit.slice(0, 5).map((item) => <li key={item.id}><span>{formatTime(item.createdAt)}</span><strong>{item.actorPseudonym}</strong><span>{item.reason}</span></li>)}</ul></div>}
    </>
  );
}

function CopyField({ label, value, method }: { label: string; value: string; method?: "GET" | "POST" }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "error">("idle");
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("error");
    }
  }
  return (
    <div className="endpoint-field">
      <span>{label}</span>
      <div>{method !== undefined && <strong>{method}</strong>}<code>{value}</code><button type="button" aria-label={`Copy ${label}`} onClick={() => void copy()}>{copyStatus === "copied" ? <RouterIcon name="check" size={15} /> : <RouterIcon name="copy" size={15} />}<span>{copyStatus === "copied" ? "Copied" : "Copy"}</span></button></div>
      {copyStatus === "error" && <small role="alert" className="inline-error">Could not copy this endpoint.</small>}
    </div>
  );
}

const AUTO_MODES: Array<{ id: AutoMode; label: string; summary: string; metric: string }> = [
  { id: "cost", label: "Cost", summary: "Cheapest route above the quality floor.", metric: "Spend first" },
  { id: "balance", label: "Balance", summary: "Complexity moves work across model tiers.", metric: "Recommended" },
  { id: "intelligence", label: "Intelligence", summary: "Strongest eligible model for every request.", metric: "Quality first" },
];
const MODEL_LADDER: readonly string[] = [...MODEL_POOLS.glm.aliases, ...MODEL_POOLS.openai.aliases, ...MODEL_POOLS.anthropic.aliases, ...MODEL_POOLS.mistral.aliases, "claude-fable-5"];

function RoutingStudio({ catalog, activity, apiBase, defaultPool }: { catalog: CatalogStatusResponse | null; activity: ActivityRow[]; apiBase: string; defaultPool: ModelPool }) {
  const [mode, setMode] = useState<AutoMode>("balance");
  const [pool, setPool] = useState<ModelPool>(defaultPool);
  const [complexity, setComplexity] = useState<ComplexityHint>("auto");
  const [qualityFloor, setQualityFloor] = useState("");
  const [costCeiling, setCostCeiling] = useState("");

  const router: Record<string, string | number> = { mode, complexity, pool };
  const parsedFloor = Number(qualityFloor);
  if (qualityFloor !== "" && Number.isFinite(parsedFloor)) router.quality_floor = Math.max(0, Math.min(1, parsedFloor));
  const parsedCost = Number(costCeiling);
  if (costCeiling !== "" && Number.isInteger(parsedCost) && parsedCost >= 0) router.max_cost_microusd = parsedCost;
  const requestBody = JSON.stringify({
    model: "auto",
    messages: [{ role: "user", content: "Your request" }],
    router,
  }, null, 2);

  const expectedLane = mode === "intelligence"
    ? "Frontier"
    : mode === "cost"
      ? parsedFloor > 0.9 ? "Strongest route meeting floor" : "Lowest-cost qualified route"
      : complexity === "simple" ? "Efficient" : complexity === "standard" ? "Balanced" : complexity === "complex" ? "Frontier" : "Classified per request";
  const poolMembers: readonly string[] = pool === "all" ? MODEL_LADDER : MODEL_POOLS[pool].aliases;
  const successful = activity.filter((row) => outcomeLabel(row) === "success" && poolMembers.includes(row.modelAlias));
  const modeRows = successful.filter((row) => row.mode === mode);
  const modelCounts = new Map<string, number>();
  for (const row of modeRows) modelCounts.set(row.modelAlias, (modelCounts.get(row.modelAlias) ?? 0) + 1);
  const topModel = [...modelCounts].sort((a, b) => b[1] - a[1])[0];
  const entries = poolMembers.map((alias) => ({ alias, available: catalog?.snapshot?.entries.find((entry) => entry.alias === alias)?.available ?? null }));

  return (
    <section className="studio" aria-labelledby="studio-heading">
      <header className="studio-header">
        <div><p className="eyebrow">Decision contract</p><h2 id="studio-heading">Configure intent. Let complexity choose the model.</h2><p>Use one portable <code>auto</code> alias. Three postures stay simple; advanced fields only tighten policy.</p></div>
        <div className="studio-live"><span aria-hidden="true" /><strong>Router online</strong><small>{catalog?.snapshot?.catalogVersion ?? "compiled catalog"}</small></div>
      </header>

      <div className="studio-grid">
        <div className="studio-controls">
          <div className="complexity-control">
            <div><label htmlFor="model-pool">Model pool</label><small>Selection and fallbacks stay in this family. Project default: {defaultPool}. This configures the request below.</small></div>
            <select id="model-pool" value={pool} onChange={(event) => setPool(event.target.value as ModelPool)}><option value="all">All permitted models</option>{Object.entries(MODEL_POOLS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}</select>
          </div>
          {pool !== "all" && <p className="ctl-copy">{MODEL_POOLS[pool].aliases.join(" → ")}. Experiments stay in this pool. Learned serving is available only after approval and a bounded pool canary; local routing and optional Jev remain active.</p>}
          <fieldset className="mode-fieldset">
            <legend>Routing posture</legend>
            <div className="mode-switcher">
              {AUTO_MODES.map((item) => <button key={item.id} type="button" className={mode === item.id ? "active" : ""} aria-pressed={mode === item.id} onClick={() => setMode(item.id)}><span>{item.label}<small>{item.metric}</small></span><p>{item.summary}</p></button>)}
            </div>
          </fieldset>

          <div className="complexity-control">
            <div><label htmlFor="complexity-hint">Complexity</label><small>Auto inspects bounded task signals locally. Override only when the caller knows more.</small></div>
            <select id="complexity-hint" value={complexity} onChange={(event) => setComplexity(event.target.value as ComplexityHint)}><option value="auto">Automatic</option><option value="simple">Simple</option><option value="standard">Standard</option><option value="complex">Complex</option></select>
          </div>

          <details className="advanced-config studio-advanced">
            <summary><span><strong>Advanced constraints</strong><small>Quality and spend guardrails</small></span><RouterIcon name="next" size={16} /></summary>
            <div className="advanced-config-body constraint-grid">
              <div className="ctl-field"><label htmlFor="quality-floor">Minimum policy score</label><input id="quality-floor" type="number" min="0" max="1" step="0.01" inputMode="decimal" placeholder="Use project policy" value={qualityFloor} onChange={(event) => setQualityFloor(event.target.value)} /><small>Hard minimum in every mode. Scores are provisional until evaluated.</small></div>
              <div className="ctl-field"><label htmlFor="cost-ceiling">Max expected cost (µUSD)</label><input id="cost-ceiling" type="number" min="0" max="1000000000" step="1" inputMode="numeric" placeholder="No request ceiling" value={costCeiling} onChange={(event) => setCostCeiling(event.target.value)} /><small>Caps the primary plus worst-case fallback plan.</small></div>
            </div>
          </details>
        </div>

        <aside className="decision-preview" aria-label="Routing contract preview">
          <p className="eyebrow">Expected behavior</p>
          <strong className="decision-lane">{expectedLane}</strong>
          <dl><div><dt>Selector</dt><dd><code>auto</code></dd></div><div><dt>Posture</dt><dd>{mode}</dd></div><div><dt>Complexity</dt><dd>{complexity}</dd></div><div><dt>Recent winner</dt><dd>{topModel === undefined ? "No sample" : `${topModel[0]} · ${topModel[1]}`}</dd></div></dl>
          <p className="preview-note">Risk, capabilities, context limits, deadlines, and the project allowlist always run before scoring.</p>
        </aside>
      </div>

      <div className="model-rail" aria-label="Current model pool">
        <span>Efficient</span>
        {entries.map((entry) => <div key={entry.alias} className={entry.available === false ? "unavailable" : ""}><strong>{entry.alias}</strong><small>{entry.available === null ? "awaiting catalog sync" : entry.available ? "listed by provider" : "unavailable"}</small></div>)}
        <span>Frontier</span>
      </div>

      <details className="request-contract">
        <summary><span><strong>Use this contract</strong><small>OpenAI-compatible request · no SDK lock-in</small></span><RouterIcon name="next" size={16} /></summary>
        <div><CopyField label="Chat completions endpoint" value={`${apiBase}/v1/chat/completions`} method="POST" /><CopyField label="Request body" value={requestBody} /></div>
      </details>
    </section>
  );
}

function RoutingProfilesPanel({
  profiles,
  onMutate,
}: {
  profiles: RoutingProfilesResponse | null;
  onMutate: (action: "set" | "delete", body: { profileId: string; modelPool?: string; providerPool?: string[]; isDefault?: boolean; reason: string }) => Promise<void>;
}) {
  const rows = profiles?.profiles ?? [];
  const builtIns = profiles?.builtIns ?? [];
  const [seed, setSeed] = useState<RoutingProfileRow | null>(null);
  const [seedNonce, setSeedNonce] = useState(0);
  const load = (row: RoutingProfileRow): void => {
    setSeed(row);
    setSeedNonce((n) => n + 1);
  };
  const clearSeed = (): void => {
    setSeed(null);
    setSeedNonce((n) => n + 1);
  };

  return (
    <section className="surface-card" aria-labelledby="profiles-heading">
      <div className="section-heading"><div><p className="eyebrow">Scenarios</p><h2 id="profiles-heading" className="ctl-h2">Routing profiles</h2><p className="section-copy">A scenario combines a model pool with an ordered provider preference — callers pick it with <code>router.profile</code>, agents can each carry their own, and the project default applies to un-annotated traffic. OpenRouter always remains the fail-safe tail.</p></div><span className="status-chip success"><span aria-hidden="true" />{rows.length} custom{profiles?.defaultProfileId !== null && profiles?.defaultProfileId !== undefined ? ` · default: ${profiles.defaultProfileId}` : ""}</span></div>
      <ProfileForm key={String(seedNonce)} seed={seed} rows={rows} onMutate={onMutate} onLoadExisting={(row) => load(row)} />
      <div className="table-scroll">
        <table className="ctl-table">
          <caption>Custom routing profiles</caption>
          <thead><tr><th scope="col">Profile</th><th scope="col">Model pool</th><th scope="col">Provider order</th><th scope="col">Default</th><th scope="col">Updated</th><th scope="col">Action</th></tr></thead>
          <tbody className="ctl-nums">
            {rows.map((row) => (
              <tr key={row.profileId}>
                <th scope="row"><code>{row.profileId}</code></th>
                <td>{row.modelPool}</td>
                <td>{row.providerPool.join(" → ")}</td>
                <td>{row.isDefault ? "default" : "—"}</td>
                <td>{formatTime(row.updatedAt)}</td>
                <td><button type="button" className="text-button" onClick={() => load(row)}>Load into editor</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="table-scroll">
        <table className="ctl-table">
          <caption>Built-in scenarios — usable by id immediately; a custom profile with the same id shadows one</caption>
          <thead><tr><th scope="col">Profile</th><th scope="col">Model pool</th><th scope="col">Provider order</th><th scope="col">Status</th></tr></thead>
          <tbody className="ctl-nums">
            {builtIns.map((row) => (
              <tr key={row.id}>
                <th scope="row"><code>{row.id}</code><small>{row.description}</small></th>
                <td>{row.modelPool}</td>
                <td>{row.providerPool.join(" → ")}</td>
                <td>{row.shadowedByCustom ? <span className="subtle-chip">shadowed by custom</span> : <span className="status-chip success"><span aria-hidden="true" />built-in</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ProfileForm({
  seed,
  rows,
  onMutate,
  onLoadExisting,
}: {
  seed: RoutingProfileRow | null;
  rows: RoutingProfileRow[];
  onMutate: (action: "set" | "delete", body: { profileId: string; modelPool?: string; providerPool?: string[]; isDefault?: boolean; reason: string }) => Promise<void>;
  onLoadExisting: (row: RoutingProfileRow) => void;
}) {
  // State initializes from the loaded profile (keyed remount); creating
  // a new scenario starts from the portable defaults. Absent lanes in a
  // loaded profile stay EMPTY — a new-profile default must never create
  // a duplicate lane in the editor (Codex review P2, ADR-0031).
  const [profileId, setProfileId] = useState(seed?.profileId ?? "plan-first");
  const [modelPool, setModelPool] = useState<ModelPool>(seed?.modelPool ?? "glm");
  const [lane1, setLane1] = useState<ProfileLaneId>(seed?.providerPool[0] ?? "zai");
  const [lane2, setLane2] = useState<ProfileLaneId | "">(
    seed === null ? "openrouter" : seed.providerPool[1] ?? "",
  );
  const [lane3, setLane3] = useState<ProfileLaneId | "">(seed?.providerPool[2] ?? "");
  const [lane4, setLane4] = useState<ProfileLaneId | "">(seed?.providerPool[3] ?? "");
  const [isDefault, setIsDefault] = useState(seed?.isDefault ?? false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const chosen: Array<ProfileLaneId | ""> = [lane1, lane2, lane3, lane4];
  const seen = new Set<string>();
  let duplicate: ProfileLaneId | null = null;
  const providerPool: ProfileLaneId[] = [];
  for (const lane of chosen) {
    if (lane === "") continue;
    if (seen.has(lane)) {
      duplicate = duplicate ?? lane;
      continue;
    }
    seen.add(lane);
    providerPool.push(lane);
  }
  const isExisting = rows.some((row) => row.profileId === profileId);
  const valuesDifferFromSaved = (() => {
    const saved = rows.find((row) => row.profileId === profileId);
    if (saved === undefined) return true;
    return saved.modelPool !== modelPool ||
      saved.isDefault !== isDefault ||
      saved.providerPool.join(",") !== providerPool.join(",");
  })();

  async function submit(action: "set" | "delete"): Promise<void> {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await onMutate(action, {
        profileId,
        ...(action === "set" ? { modelPool, providerPool, isDefault } : {}),
        reason,
      });
      setReason("");
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "routing profile update failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="ctl-form" onSubmit={(event) => { event.preventDefault(); void submit("set"); }}>
      <div className="ctl-field"><label htmlFor="profile-id">Profile id</label><input id="profile-id" value={profileId} pattern="[a-z0-9][a-z0-9-]{0,63}" onChange={(event) => { setProfileId(event.target.value); setSaved(false); }} required /><small>Lowercase slug. Callers reference it as <code>router.profile</code>.{isExisting && <span> This id already exists — submitting overwrites it.{" "}<button type="button" className="text-button" onClick={() => { const row = rows.find((row) => row.profileId === profileId); if (row !== undefined) onLoadExisting(row); }}>Load its saved values</button></span>}</small></div>
      <div className="ctl-field"><label htmlFor="profile-pool">Scenario model pool</label><select id="profile-pool" value={modelPool} onChange={(event) => setModelPool(event.target.value as ModelPool)}><option value="all">All permitted models</option>{Object.entries(MODEL_POOLS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}</select></div>
      <div className="ctl-field"><label htmlFor="profile-lane-1">Provider preference</label><div className="profile-lane-grid"><select id="profile-lane-1" aria-label="First provider lane" value={lane1} onChange={(event) => setLane1(event.target.value as ProfileLaneId)}>{PROFILE_LANES.map((lane) => <option key={lane} value={lane}>{lane}</option>)}</select><select id="profile-lane-2" aria-label="Second provider lane" value={lane2} onChange={(event) => setLane2(event.target.value as ProfileLaneId | "")}><option value="">— none —</option>{PROFILE_LANES.map((lane) => <option key={lane} value={lane}>{lane}</option>)}</select><select id="profile-lane-3" aria-label="Third provider lane" value={lane3} onChange={(event) => setLane3(event.target.value as ProfileLaneId | "")}><option value="">— none —</option>{PROFILE_LANES.map((lane) => <option key={lane} value={lane}>{lane}</option>)}</select><select id="profile-lane-4" aria-label="Fourth provider lane" value={lane4} onChange={(event) => setLane4(event.target.value as ProfileLaneId | "")}><option value="">— none —</option>{PROFILE_LANES.map((lane) => <option key={lane} value={lane}>{lane}</option>)}</select></div><small>{duplicate !== null ? `Duplicate lane: ${duplicate}.` : "Tried top-down per candidate; structured-output and privacy rules still apply."}</small></div>
      <div className="ctl-field"><label htmlFor="profile-reason">Audit reason</label><input id="profile-reason" value={reason} minLength={1} maxLength={280} onChange={(event) => setReason(event.target.value)} required /></div>
      <div className="ctl-field checkbox-field"><label htmlFor="profile-default"><input id="profile-default" type="checkbox" checked={isDefault} onChange={(event) => setIsDefault(event.target.checked)} /> Make this the project default scenario</label></div>
      <div className="ctl-actions">
        <button type="submit" className="btn btn-primary" disabled={busy || reason.trim() === "" || duplicate !== null}>{busy ? "Applying…" : isExisting ? "Update profile" : "Create profile"}</button>
        {isExisting && <button type="button" className="btn btn-danger" disabled={busy || reason.trim() === ""} onClick={() => { void submit("delete"); }}>Delete profile</button>}
      </div>
      {error !== null && <p className="ctl-error" role="alert">{error}</p>}
      {saved && error === null && <p className="ctl-copy" role="status">Routing profile applied.</p>}
    </form>
  );
}

function TaskRoutesPanel({
  routes,
  catalog,
  onUpdate,
}: {
  routes: TaskRoutesResponse | null;
  catalog: CatalogStatusResponse | null;
  onUpdate: (taskKey: string, alias: string | null, reason: string) => Promise<void>;
}) {
  const [taskKey, setTaskKey] = useState<string>("ui-implementation");
  const [alias, setAlias] = useState<string>("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const aliases = (catalog?.snapshot?.entries ?? []).map((entry) => entry.alias);
  const current = new Map((routes?.routes ?? []).map((row) => [row.taskKey, row]));
  const pinned = current.get(taskKey);

  async function submit(nextAlias: string | null): Promise<void> {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await onUpdate(taskKey, nextAlias, reason);
      setReason("");
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "task route update failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="surface-card" aria-labelledby="task-routes-heading">
      <div className="section-heading"><div><p className="eyebrow">Task routing</p><h2 id="task-routes-heading" className="ctl-h2">Pin models to tasks</h2><p className="section-copy">Map a task family or subtype to a preferred model. The pin leads automatic routing only when the alias passes every hard filter — allowlists, risk ceilings, and quality floors always win. Pins are audited.</p></div><span className="status-chip success"><span aria-hidden="true" />{(routes?.routes ?? []).length} pinned</span></div>
      <form className="ctl-form" onSubmit={(event) => { event.preventDefault(); void submit(alias === "" ? null : alias); }}>
        <div className="ctl-field">
          <label htmlFor="task-route-key">Task</label>
          <select id="task-route-key" value={taskKey} onChange={(event) => { setTaskKey(event.target.value); setSaved(false); }}>
            <optgroup label="Task families">{TASK_ROUTE_FAMILIES.map((key) => <option key={key} value={key}>{key}</option>)}</optgroup>
            <optgroup label="Subtypes">{TASK_ROUTE_SUBTYPES.map((key) => <option key={key} value={key}>{key}</option>)}</optgroup>
          </select>
        </div>
        <div className="ctl-field">
          <label htmlFor="task-route-alias">Preferred model</label>
          <select id="task-route-alias" value={alias} onChange={(event) => { setAlias(event.target.value); setSaved(false); }}>
            <option value="">No pin (scored routing)</option>
            {aliases.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
          </select>
          <small>Only aliases the project permits will ever serve; others are rejected here.</small>
        </div>
        <div className="ctl-field">
          <label htmlFor="task-route-reason">Audit reason</label>
          <input id="task-route-reason" value={reason} minLength={1} maxLength={280} onChange={(event) => setReason(event.target.value)} required />
          <small>{pinned === undefined ? "No pin for this task." : `Currently pinned to ${pinned.alias}.`}</small>
        </div>
        <div className="ctl-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || reason.trim() === "" || (alias === "" && pinned === undefined)}>{busy ? "Applying…" : pinned === undefined ? "Pin model" : "Update pin"}</button>
          {pinned !== undefined && <button type="button" className="btn btn-danger" disabled={busy || reason.trim() === ""} onClick={() => { void submit(null); }}>Remove pin</button>}
        </div>
        {error !== null && <p className="ctl-error" role="alert">{error}</p>}
        {saved && error === null && <p className="ctl-copy" role="status">Task route applied.</p>}
      </form>
      {(routes?.routes ?? []).length > 0 && (
        <div className="table-scroll">
          <table className="ctl-table">
            <caption>Active task-route pins</caption>
            <thead><tr><th scope="col">Task</th><th scope="col">Model</th><th scope="col">Updated</th></tr></thead>
            <tbody className="ctl-nums">
              {(routes?.routes ?? []).map((row) => (
                <tr key={row.taskKey}><th scope="row">{row.taskKey}</th><td>{row.alias}</td><td>{formatTime(row.updatedAt)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function GuardrailSection({
  status,
  experiment,
}: {
  status: GuardrailStatus | null;
  experiment: ExperimentRow | null;
}) {
  return (
    <section aria-labelledby="guardrail-heading" className="ctl-card">
      <h2 id="guardrail-heading" className="ctl-h2">
        Guardrails
      </h2>
      <p className="ctl-copy">
        Automated stop rules compare the treatment arm against the static control arm once the
        configured minimum sample exists. Missing evidence never stops (or promotes) anything.
      </p>
      {experiment === null || status === null ? (
        <p className="ctl-empty">
          No running experiment. Guardrail evidence appears here while an experiment runs.
        </p>
      ) : (
        <>
          <p className="ctl-copy">
            Experiment <code>{experiment.name}</code>: current decision{" "}
            <strong>{status.decision.decision}</strong>
            {status.decision.breached.length > 0
              ? ` (breached: ${status.decision.breached.join(", ")})`
              : ""}
            .
          </p>
          {status.evidence !== null && (
            <table className="ctl-table">
              <caption>Per-cohort evidence (metadata only)</caption>
              <thead>
                <tr>
                  <th scope="col">Cohort</th>
                  <th scope="col">Observations</th>
                  <th scope="col">Error rate</th>
                  <th scope="col">p95 duration ms</th>
                  <th scope="col">Mean reward</th>
                  <th scope="col">Spend micro-USD</th>
                </tr>
              </thead>
              <tbody className="ctl-nums">
                {[status.evidence.control, status.evidence.treatment].map((row) => (
                  <tr key={row.cohort}>
                    <th scope="row">{row.cohort}</th>
                    <td>{row.n}</td>
                    <td>{(row.errorRate * 100).toFixed(1)}%</td>
                    <td>{row.p95DurationMs ?? "—"}</td>
                    <td>{row.meanReward === null ? "—" : row.meanReward.toFixed(3)}</td>
                    <td>{row.spendMicrousd}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

function CatalogSection({ status }: { status: CatalogStatusResponse | null }) {
  const snapshot = status?.snapshot ?? null;
  return (
    <section aria-labelledby="catalog-heading" className="ctl-card">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Provider health</p>
          <h2 id="catalog-heading" className="ctl-h2">Model catalog</h2>
          <p className="ctl-copy">OpenRouter availability, pricing, limits, and feature drift. Remote data is advisory and cannot add routes or change policy.</p>
        </div>
        <span className={`status-chip ${snapshot !== null && status?.stale === false ? "success" : "warning"}`}><span aria-hidden="true" />{snapshot === null ? "Awaiting first sync" : status?.stale ? "Stale" : "Fresh"}</span>
      </div>
      <div className="routing-bands" aria-label="Automatic complexity bands"><div><strong>0.00–0.35</strong><span>Efficient</span><small>Cheapest model that clears the task quality floor.</small></div><div><strong>0.36–0.74</strong><span>Balanced</span><small>Quality, cost, latency, and reliability utility.</small></div><div><strong>0.75–1.00</strong><span>Frontier</span><small>Strongest eligible model with deterministic ties.</small></div></div>
      {snapshot === null ? (
        <div className="empty-state"><strong>No provider snapshot yet</strong><span>The scheduled Worker sync will populate this view. Routing continues from the compiled allowlist.</span></div>
      ) : (
        <>
          <p className="ctl-hint">Catalog {snapshot.catalogVersion} · fetched {new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(snapshot.fetchedAt)} · routing source: compiled allowlist</p>
          <div className="table-scroll">
            <table className="ctl-table">
              <caption className="sr-only">Vetted model availability and catalog drift</caption>
              <thead><tr><th scope="col">Alias</th><th scope="col">Availability</th><th scope="col">Input / output per MTok</th><th scope="col">Context / output</th><th scope="col">Features</th><th scope="col">Drift</th></tr></thead>
              <tbody className="ctl-nums">{snapshot.entries.map((entry) => <tr key={entry.alias}><th scope="row">{entry.alias}<small>{entry.upstreamModel}</small></th><td><span className={`status-chip ${entry.available ? "success" : "error"}`}><span aria-hidden="true" />{entry.available ? "Available" : "Missing"}</span></td><td>{entry.inputUsdPerMtok === null ? "—" : `$${entry.inputUsdPerMtok.toFixed(2)}`} / {entry.outputUsdPerMtok === null ? "—" : `$${entry.outputUsdPerMtok.toFixed(2)}`}</td><td>{entry.contextWindow?.toLocaleString() ?? "—"}<small>{entry.maxOutputTokens?.toLocaleString() ?? "—"} max output</small></td><td>{entry.tools === null ? "—" : entry.tools ? "Tools" : "No tools"}<small>{entry.structuredOutputs ? "Structured output" : "No structured output"}</small></td><td>{entry.pricingChanged || entry.limitsReduced ? <span className="status-chip warning"><span aria-hidden="true" />Review</span> : <span className="subtle-chip">Matched</span>}</td></tr>)}</tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function EvaluationSection({
  shadow,
  config,
  dashboardProjectBase,
  recentRequests,
}: {
  shadow: ShadowReportResponse | null;
  config: Summary["project"]["shadow"];
  dashboardProjectBase: string;
  recentRequests: ActivityRow[];
}) {
  const [requestIdValue, setRequestIdValue] = useState("");
  const [signal, setSignal] = useState<"thumbs" | "rating" | "task_outcome">("thumbs");
  const [reward, setReward] = useState("1");
  const [feedbackState, setFeedbackState] = useState<"idle" | "sending" | "accepted" | "error">("idle");
  const [feedbackMessage, setFeedbackMessage] = useState("");
  async function submitFeedback(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFeedbackState("sending");
    const response = await fetch(`${dashboardProjectBase}/router/feedback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request_id: requestIdValue, signal_type: signal, reward: Number(reward), validator_version: "human-dashboard-v1", idempotency_key: crypto.randomUUID() }),
    });
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (response.ok) {
      setFeedbackState("accepted");
      setFeedbackMessage("Feedback accepted and linked to evaluation evidence.");
    } else {
      setFeedbackState("error");
      setFeedbackMessage(body?.error?.message ?? `HTTP ${response.status}`);
    }
  }
  return (
    <div className="page-stack">
      <section className="metric-grid" aria-label="Shadow evaluation summary">
        <MetricCard label="Shadow samples" value={String(shadow?.report.sampleSize ?? 0)} detail={shadow?.alias ?? "target not configured"} tone="blue" />
        <MetricCard label="Pass rate" value={shadow?.report.quality.passRate === null || shadow === null ? "—" : `${(shadow.report.quality.passRate * 100).toFixed(1)}%`} detail="validator result" tone="green" />
        <MetricCard label="p95 latency" value={shadow?.report.latency.p95Ms === null || shadow === null ? "—" : formatDuration(shadow.report.latency.p95Ms)} detail="shadow generation" tone="amber" />
        <MetricCard label="Decision" value={shadow?.report.decision.replaceAll("_", " ") ?? "no evidence"} detail="never auto-promoted" tone="slate" />
      </section>
      <section className="ctl-card">
        <div className="section-heading"><div><p className="eyebrow">Shadow models</p><h2 className="ctl-h2">Promotion evidence</h2><p className="ctl-copy">Shadow requests never affect the primary response. Promotion remains evidence-gated and requires an explicit operator action.</p></div>{config?.enabled ? <span className="status-chip success"><span aria-hidden="true" />Sampling {((config.sampleBps / 100)).toFixed(1)}%</span> : <span className="status-chip warning"><span aria-hidden="true" />Disabled</span>}</div>
        {shadow === null ? <div className="empty-state"><strong>No shadow report</strong><span>Configure a shadow target and sampling budget to collect offline evidence.</span></div> : <>
          <dl className="detail-list ctl-nums"><div><dt>Paired samples</dt><dd>{shadow.report.pairedValidatorSamples}</dd></div><div><dt>Shadow wins</dt><dd>{shadow.report.pairedQuality.shadowWins}</dd></div><div><dt>Primary wins</dt><dd>{shadow.report.pairedQuality.primaryWins}</dd></div><div><dt>Failures</dt><dd>{shadow.report.failures.count}</dd></div><div><dt>Actual/estimated shadow cost</dt><dd>{formatCost(shadow.report.cost.shadowActualMicrousd)}</dd></div><div><dt>Cost ratio</dt><dd>{shadow.report.cost.estimatedRatio === null ? "—" : `${shadow.report.cost.estimatedRatio.toFixed(2)}×`}</dd></div></dl>
          {shadow.report.limitations.length > 0 && <div className="settings-note"><RouterIcon name="activity" size={17} /><span><strong>Evidence limitations</strong>{shadow.report.limitations.map((item) => item.replaceAll("_", " ")).join(" · ")}</span></div>}
          <div className="table-scroll"><table className="ctl-table"><caption>Latest shadow evaluations</caption><thead><tr><th scope="col">Time</th><th scope="col">Primary → shadow</th><th scope="col">Task</th><th scope="col">Validator</th><th scope="col">Latency</th><th scope="col">Cost</th></tr></thead><tbody className="ctl-nums">{shadow.evaluations.map((row) => <tr key={row.jobId}><td>{formatTime(row.createdAt)}</td><td>{row.primaryAlias} → {row.shadowAlias}</td><td>{row.taskClass}</td><td>{row.shadowValid === null ? "unknown" : row.shadowValid ? "pass" : "fail"}</td><td>{row.shadowLatencyMs === null ? "—" : formatDuration(row.shadowLatencyMs)}</td><td>{formatCost(row.actualMicrousd ?? row.estimatedMicrousd)}</td></tr>)}</tbody></table></div>
        </>}
      </section>
      <section className="ctl-card">
        <h2 className="ctl-h2">Human feedback</h2>
        <p className="ctl-copy">Attach a normalized signal to an experiment or adaptive request. Free-text feedback is intentionally not stored.</p>
        <form className="ctl-form" onSubmit={(event) => void submitFeedback(event)}>
          <div className="ctl-field"><label htmlFor="feedback-request">Request ID</label><input id="feedback-request" list="recent-request-ids" value={requestIdValue} onChange={(event) => setRequestIdValue(event.target.value)} required /><datalist id="recent-request-ids">{recentRequests.slice(0, 20).map((row) => <option key={row.id} value={row.requestId} />)}</datalist></div>
          <div className="ctl-field"><label htmlFor="feedback-signal">Signal</label><select id="feedback-signal" value={signal} onChange={(event) => setSignal(event.target.value as typeof signal)}><option value="thumbs">Thumbs</option><option value="rating">Rating</option><option value="task_outcome">Task outcome</option></select></div>
          <div className="ctl-field"><label htmlFor="feedback-reward">Reward (-1 to 1)</label><input id="feedback-reward" type="number" min="-1" max="1" step="0.1" value={reward} onChange={(event) => setReward(event.target.value)} required /></div>
          {feedbackState === "accepted" && <p className="ctl-notice" role="status">{feedbackMessage}</p>}
          {feedbackState === "error" && <p className="ctl-error" role="alert">{feedbackMessage}</p>}
          <button type="submit" className="btn btn-primary" disabled={feedbackState === "sending"}>{feedbackState === "sending" ? "Submitting…" : "Submit feedback"}</button>
        </form>
      </section>
    </div>
  );
}

interface ConfirmableProps {
  confirmAction: ConfirmAction | null;
  confirmReason: string;
  setConfirmReason: (value: string) => void;
  busy: boolean;
  onPrepare: (action: ConfirmAction) => void;
  onCancel: () => void;
  onConfirm: () => void;
}

function ConfirmationForm(props: ConfirmableProps & { action: ConfirmAction; label: string }) {
  const { action, label, confirmReason, setConfirmReason, busy, onCancel, onConfirm } = props;
  return (
    <form
      className="ctl-confirm"
      onSubmit={(event) => {
        event.preventDefault();
        onConfirm();
      }}
    >
      <p className="ctl-copy">
        Confirm {label}
        {action.kind === "publish" || action.kind === "rollback" ? ` ${action.version}` : ""}. This
        action is audited and requires a reason.
      </p>
      <div className="ctl-field">
        <label htmlFor={`confirm-reason-${action.kind}`}>Reason (required)</label>
        <input
          id={`confirm-reason-${action.kind}`}
          name={`confirm-reason-${action.kind}`}
          type="text"
          value={confirmReason}
          onChange={(event) => setConfirmReason(event.target.value)}
          minLength={1}
          maxLength={280}
          required
        />
      </div>
      <div className="ctl-actions">
        <button type="submit" className="btn btn-danger" disabled={busy}>
          Confirm {label}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function PolicySection(
  props: ConfirmableProps & {
    policies: PolicyRow[];
    error: string | null;
    onCreateDraft: (policy: unknown, reason: string) => Promise<boolean>;
  },
) {
  const { policies, confirmAction } = props;
  const [draftJson, setDraftJson] = useState("");
  const [draftReason, setDraftReason] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);

  return (
    <section aria-labelledby="policies-heading" className="ctl-card">
      <h2 id="policies-heading" className="ctl-h2">
        Policies
      </h2>
      <p className="ctl-copy">
        Policy documents are immutable and hash-verified. Publishing or rolling back is one audited
        D1 transaction and invalidates the cached snapshot — no application deployment is involved.
      </p>
      {props.error !== null && (
        <p role="alert" className="ctl-error">
          {props.error}
        </p>
      )}
      {policies.length === 0 ? (
        <p className="ctl-empty">No stored policies; the project uses the compiled default.</p>
      ) : (
        <table className="ctl-table">
          <caption>Policy versions (most recent first)</caption>
          <thead>
            <tr>
              <th scope="col">Version</th>
              <th scope="col">Status</th>
              <th scope="col">Document hash</th>
              <th scope="col">Create reason</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody className="ctl-nums">
            {policies.map((policy) => (
              <tr key={policy.version}>
                <th scope="row">{policy.version}</th>
                <td>{policy.status}</td>
                <td>{shortHash(policy.docHash)}</td>
                <td className="ctl-wide">{policy.createReason ?? "—"}</td>
                <td>
                  <div className="ctl-actions">
                    {policy.status === "draft" && (
                      <button
                        type="button"
                        className="btn"
                        disabled={props.busy}
                        onClick={() => props.onPrepare({ kind: "publish", version: policy.version })}
                      >
                        Publish…
                      </button>
                    )}
                    {policy.status === "retired" && (
                      <button
                        type="button"
                        className="btn"
                        disabled={props.busy}
                        onClick={() => props.onPrepare({ kind: "rollback", version: policy.version })}
                      >
                        Roll back to this…
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {confirmAction?.kind === "publish" && (
        <ConfirmationForm {...props} action={confirmAction} label="publish" />
      )}
      {confirmAction?.kind === "rollback" && (
        <ConfirmationForm {...props} action={confirmAction} label="rollback" />
      )}

      <form
        className="ctl-form"
        onSubmit={(event) => {
          event.preventDefault();
          setDraftError(null);
          let policy: unknown;
          try {
            policy = JSON.parse(draftJson) as unknown;
          } catch {
            setDraftError("Policy document is not valid JSON.");
            return;
          }
          void props.onCreateDraft(policy, draftReason).then((ok) => {
            if (ok) {
              setDraftJson("");
              setDraftReason("");
            }
          });
        }}
      >
        <h3 className="ctl-h3">Create an immutable draft</h3>
        <div className="ctl-field">
          <label htmlFor="policy-json">Policy document (JSON)</label>
          <textarea
            id="policy-json"
            name="policy-json"
            rows={6}
            value={draftJson}
            onChange={(event) => setDraftJson(event.target.value)}
            placeholder='{"schema":1,"version":"v3", …}'
            required
          />
        </div>
        <div className="ctl-field">
          <label htmlFor="policy-reason">Reason (required)</label>
          <input
            id="policy-reason"
            name="policy-reason"
            type="text"
            value={draftReason}
            onChange={(event) => setDraftReason(event.target.value)}
            minLength={1}
            maxLength={280}
            required
          />
        </div>
        {draftError !== null && (
          <p role="alert" className="ctl-error">
            {draftError}
          </p>
        )}
        <button type="submit" className="btn" disabled={props.busy}>
          Create draft
        </button>
      </form>
      <p className="ctl-hint">Draft creation calls POST /v1/admin/policies with this key.</p>
    </section>
  );
}

function ExperimentSection(
  props: ConfirmableProps & {
    experiments: ExperimentRow[];
    error: string | null;
    onStart: (experimentId: string) => void;
    onCreate: (body: unknown) => void;
  },
) {
  const { experiments, confirmAction } = props;
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"request" | "session">("request");
  const [treatmentVersion, setTreatmentVersion] = useState("");
  const [allocationBps, setAllocationBps] = useState("5000");
  const [guardrailsJson, setGuardrailsJson] = useState(DEFAULT_GUARDRAILS);
  const [createReason, setCreateReason] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  return (
    <section aria-labelledby="experiments-heading" className="ctl-card">
      <h2 id="experiments-heading" className="ctl-h2">
        Experiments
      </h2>
      <p className="ctl-copy">
        Every experiment keeps an immutable <code>static:baseline</code> control arm; the treatment
        arm must reference a currently accepted policy. Allocation is in basis points (1–9999), so
        control always keeps at least 1 bps.
      </p>
      {props.error !== null && (
        <p role="alert" className="ctl-error">
          {props.error}
        </p>
      )}
      {experiments.length === 0 ? (
        <p className="ctl-empty">No experiments yet.</p>
      ) : (
        <table className="ctl-table">
          <caption>Experiments (most recent first)</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">State</th>
              <th scope="col">Scope</th>
              <th scope="col">Treatment</th>
              <th scope="col">Allocation bps</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody className="ctl-nums">
            {experiments.map((experiment) => (
              <tr key={experiment.id}>
                <th scope="row">{experiment.name}</th>
                <td>{experiment.state}</td>
                <td>{experiment.scope}</td>
                <td>{experiment.treatmentPolicyVersion}</td>
                <td>{experiment.allocationBps}</td>
                <td>
                  <div className="ctl-actions">
                    {experiment.state === "draft" && (
                      <button
                        type="button"
                        className="btn"
                        disabled={props.busy}
                        onClick={() => props.onStart(experiment.id)}
                      >
                        Start
                      </button>
                    )}
                    {experiment.state === "running" && (
                      <>
                        <button
                          type="button"
                          className="btn"
                          disabled={props.busy}
                          onClick={() =>
                            props.onPrepare({ kind: "evaluate", experimentId: experiment.id })
                          }
                        >
                          Evaluate guardrails…
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={props.busy}
                          onClick={() => props.onPrepare({ kind: "stop", experimentId: experiment.id })}
                        >
                          Stop…
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {confirmAction?.kind === "stop" && (
        <ConfirmationForm {...props} action={confirmAction} label="stop" />
      )}
      {confirmAction?.kind === "evaluate" && (
        <ConfirmationForm {...props} action={confirmAction} label="guardrail evaluation" />
      )}

      <form
        className="ctl-form"
        onSubmit={(event) => {
          event.preventDefault();
          setCreateError(null);
          let guardrails: unknown;
          try {
            guardrails = JSON.parse(guardrailsJson) as unknown;
          } catch {
            setCreateError("Guardrails are not valid JSON.");
            return;
          }
          props.onCreate({
            name,
            scope,
            treatment_policy_version: treatmentVersion,
            allocation_bps: Number(allocationBps),
            guardrails,
            reason: createReason,
          });
        }}
      >
        <h3 className="ctl-h3">Create draft experiment</h3>
        <div className="ctl-field">
          <label htmlFor="exp-name">Name</label>
          <input
            id="exp-name"
            name="exp-name"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            minLength={1}
            maxLength={128}
            required
          />
        </div>
        <div className="ctl-field">
          <label htmlFor="exp-scope">Scope</label>
          <select
            id="exp-scope"
            name="exp-scope"
            value={scope}
            onChange={(event) => setScope(event.target.value === "session" ? "session" : "request")}
          >
            <option value="request">request</option>
            <option value="session">session</option>
          </select>
        </div>
        <div className="ctl-field">
          <label htmlFor="exp-treatment">Treatment policy version (must be accepted)</label>
          <input
            id="exp-treatment"
            name="exp-treatment"
            type="text"
            value={treatmentVersion}
            onChange={(event) => setTreatmentVersion(event.target.value)}
            pattern="v[0-9]+"
            required
          />
        </div>
        <div className="ctl-field">
          <label htmlFor="exp-bps">Treatment allocation (basis points, 1–9999)</label>
          <input
            id="exp-bps"
            name="exp-bps"
            type="number"
            min={1}
            max={9999}
            value={allocationBps}
            onChange={(event) => setAllocationBps(event.target.value)}
            required
          />
        </div>
        <div className="ctl-field">
          <label htmlFor="exp-guardrails">Guardrails (strict JSON)</label>
          <textarea
            id="exp-guardrails"
            name="exp-guardrails"
            rows={6}
            value={guardrailsJson}
            onChange={(event) => setGuardrailsJson(event.target.value)}
            required
          />
        </div>
        <div className="ctl-field">
          <label htmlFor="exp-reason">Reason (required)</label>
          <input
            id="exp-reason"
            name="exp-reason"
            type="text"
            value={createReason}
            onChange={(event) => setCreateReason(event.target.value)}
            minLength={1}
            maxLength={280}
            required
          />
        </div>
        {createError !== null && (
          <p role="alert" className="ctl-error">
            {createError}
          </p>
        )}
        <button type="submit" className="btn" disabled={props.busy}>
          Create experiment draft
        </button>
      </form>
    </section>
  );
}

function editableAdaptiveConfig(config: AdaptiveConfig): Record<string, unknown> {
  return {
    enabled: config.enabled,
    minTrainSamples: config.minTrainSamples,
    minHoldoutSamples: config.minHoldoutSamples,
    qualityMargin: config.qualityMargin,
    maxUncertainty: config.maxUncertainty,
    holdoutBps: config.holdoutBps,
    explorationBps: config.explorationBps,
    driftMinSamples: config.driftMinSamples,
    driftMaxQualityDrop: config.driftMaxQualityDrop,
    driftMaxErrorDelta: config.driftMaxErrorDelta,
    requiredCostReductionBps: config.requiredCostReductionBps,
    retentionDays: config.retentionDays,
  };
}

function AdaptiveSection({
  status,
  poolServing,
  busy,
  error,
  onPost,
}: {
  status: AdaptiveSummary;
  poolServing: Partial<Record<NamedPool, PoolServingStatus>>;
  busy: boolean;
  error: string | null;
  onPost: (path: string, body: unknown) => Promise<boolean>;
}) {
  const [configJson, setConfigJson] = useState(
    JSON.stringify(editableAdaptiveConfig(status.config), null, 2),
  );
  const [configReason, setConfigReason] = useState("");
  const [configError, setConfigError] = useState<string | null>(null);
  const [learningReason, setLearningReason] = useState("");
  const [promotionAlias, setPromotionAlias] = useState("");
  const [promotionPool, setPromotionPool] = useState<ModelPool>("all");
  const [evidenceSource, setEvidenceSource] = useState<"shadow_report" | "stage4_experiment">(
    "stage4_experiment",
  );
  const [evidenceId, setEvidenceId] = useState("");
  const [promotionReason, setPromotionReason] = useState("");
  const [retireAlias, setRetireAlias] = useState("");
  const [retireReason, setRetireReason] = useState("");
  const [runReason, setRunReason] = useState("");
  const [runPool, setRunPool] = useState<ModelPool>("all");
  const [selectedPool, setSelectedPool] = useState<NamedPool>("glm");
  const [poolRunId, setPoolRunId] = useState("");
  const [poolStageReason, setPoolStageReason] = useState("");
  const [poolActivateReason, setPoolActivateReason] = useState("");
  const [poolCanaryBps, setPoolCanaryBps] = useState<number | null>(null);
  const [poolCanaryReason, setPoolCanaryReason] = useState("");
  const [poolRevertReason, setPoolRevertReason] = useState("");
  const [activateRun, setActivateRun] = useState("");
  const [activateReason, setActivateReason] = useState("");
  const [revertReason, setRevertReason] = useState("");
  const [driftReason, setDriftReason] = useState("");
  const selectedPoolStatus = poolServing[selectedPool];

  return (
    <section aria-labelledby="adaptive-heading" className="ctl-card">
      <h2 id="adaptive-heading" className="ctl-h2">
        Bounded adaptive routing
      </h2>
      <p className="ctl-copy">
        Training can materialize candidates, but it never activates traffic. An operator must
        confirm a run whose holdout is quality-safe and at least 20% cheaper per successful
        outcome. Unknown, high-risk, tool, and low-confidence traffic remains on{" "}
        <code>static:baseline</code>.
      </p>
      {error !== null && (
        <p role="alert" className="ctl-error">
          {error}
        </p>
      )}

      <dl className="ctl-kv ctl-nums">
        <div>
          <dt>Adaptive status</dt>
          <dd>{status.liveLearning.effective ? "live" : "off"}</dd>
        </div>
        <div>
          <dt>Environment permission</dt>
          <dd>{status.liveLearning.environmentAllowed ? "allowed" : "blocked"}</dd>
        </div>
        <div>
          <dt>Safe selector</dt>
          <dd>{status.config.safeSelector}</dd>
        </div>
        <div>
          <dt>Required saving</dt>
          <dd>{(status.config.requiredCostReductionBps / 100).toFixed(1)}%</dd>
        </div>
        <div>
          <dt>Deployment</dt>
          <dd>{status.deployment?.state ?? "none"}</dd>
        </div>
        <div>
          <dt>Drift decision</dt>
          <dd>{status.drift?.decision ?? "insufficient evidence"}</dd>
        </div>
      </dl>

      <section className={`learning-control ${status.liveLearning.effective ? "enabled" : ""}`}>
        <div><span className="learning-icon"><RouterIcon name="adaptive" /></span><span><strong>Live learning</strong><small>{status.liveLearning.environmentAllowed ? status.config.enabled ? "Serving the operator-approved adaptive deployment within holdout, exploration, and drift limits." : "Environment allows learning. Enable it per project when promotion evidence and budgets are ready." : "Blocked by ROUTER_LIVE_LEARNING=off. The UI cannot override the environment kill switch."}</small></span></div>
        <form onSubmit={(event) => {
          event.preventDefault();
          const next = { ...editableAdaptiveConfig(status.config), enabled: !status.config.enabled };
          void onPost("/config", { ...next, reason: learningReason }).then((ok) => { if (ok) setLearningReason(""); });
        }}>
          <label htmlFor="learning-toggle-reason">Audit reason</label>
          <input id="learning-toggle-reason" value={learningReason} onChange={(event) => setLearningReason(event.target.value)} minLength={1} maxLength={280} placeholder={status.config.enabled ? "Why learning is being paused" : "Why learning is safe to enable"} required />
          <button type="submit" className={`btn ${status.config.enabled ? "btn-danger" : "btn-primary"}`} disabled={busy || (!status.liveLearning.environmentAllowed && !status.config.enabled)}>{status.config.enabled ? "Disable live learning" : "Enable live learning"}</button>
        </form>
      </section>

      <section className="pool-serving" aria-labelledby="pool-serving-heading">
        <div className="section-heading"><div><p className="eyebrow">Named model pools</p><h3 id="pool-serving-heading" className="ctl-h3">Controlled rollout</h3><p className="section-copy">Stage a pool-specific run, activate its audited epoch at 0% traffic, then opt into a maximum 5% canary. Other pools stay unchanged.</p></div></div>
        <div className="ctl-field"><label htmlFor="adaptive-pool-select">Model pool</label><select id="adaptive-pool-select" value={selectedPool} onChange={(event) => { setSelectedPool(event.target.value as NamedPool); setPoolCanaryBps(null); }}>
          {(["glm", "openai", "anthropic"] as const).map((pool) => <option key={pool} value={pool}>{MODEL_POOLS[pool].label}</option>)}
        </select></div>
        {selectedPoolStatus === undefined ? <p className="ctl-empty">Pool status unavailable. Refresh after the API is deployed.</p> : <>
          <dl className="ctl-kv ctl-nums">
            <div><dt>Staged run</dt><dd>{selectedPoolStatus.deployment?.state === "staged" ? selectedPoolStatus.deployment.runId : "none"}</dd></div>
            <div><dt>Serving epoch</dt><dd>{selectedPoolStatus.serving?.id ?? "none"}</dd></div>
            <div><dt>Canary traffic</dt><dd>{(selectedPoolStatus.canaryBps / 100).toFixed(2)}%</dd></div>
            <div><dt>Effective</dt><dd>{selectedPoolStatus.effectiveServing ? "live canary" : "off"}</dd></div>
            <div><dt>Drift</dt><dd>{selectedPoolStatus.drift?.decision ?? "awaiting traffic"}</dd></div>
          </dl>
          <p className="ctl-copy">{!selectedPoolStatus.globalEnabled ? "ROUTER_LIVE_LEARNING=off blocks serving." : !status.config.enabled ? "Enable project live learning before activation." : selectedPoolStatus.serving === null ? "No named-pool epoch is active. Traffic uses the accepted routing policy." : selectedPoolStatus.canaryBps === 0 ? "Epoch active at 0%. No named learned traffic yet." : "Traffic outside this canary uses the accepted routing policy; a static holdout remains inside the canary."}</p>
          <p className="ctl-copy">Promoted in {selectedPool}: {(selectedPoolStatus.promotions ?? []).filter((item) => item.state === "accepted").map((item) => item.alias).join(", ") || "none yet"}. Promotion requires a completed experiment from this pool.</p>
          <div className="pool-serving-actions">
            <form className="ctl-form" onSubmit={(event) => { event.preventDefault(); void onPost("/pool-deployments/stage", { pool: selectedPool, run_id: poolRunId, reason: poolStageReason }).then((ok) => { if (ok) { setPoolRunId(""); setPoolStageReason(""); } }); }}>
              <h4>1. Stage evidence</h4>
              <div className="ctl-field"><label htmlFor="pool-run-id">Eligible {selectedPool} run</label><input id="pool-run-id" list="eligible-pool-runs" value={poolRunId} onChange={(event) => setPoolRunId(event.target.value)} placeholder="Choose or paste a run ID" required /><datalist id="eligible-pool-runs">{status.runs.filter((run) => run.pool === selectedPool && run.state === "eligible").map((run) => <option key={run.id} value={run.id}>{run.costReductionBps === null ? "Cost unknown" : `${(run.costReductionBps / 100).toFixed(1)}% saving`}</option>)}</datalist></div>
              <div className="ctl-field"><label htmlFor="pool-stage-reason">Audit reason</label><input id="pool-stage-reason" value={poolStageReason} onChange={(event) => setPoolStageReason(event.target.value)} minLength={1} maxLength={280} required /></div>
              <button className="btn" type="submit" disabled={busy || selectedPoolStatus.deployment?.state === "staged"}>Stage selected run</button>
            </form>
            <form className="ctl-form" onSubmit={(event) => { event.preventDefault(); void onPost("/pool-serving/activate", { pool: selectedPool, reason: poolActivateReason }).then((ok) => { if (ok) setPoolActivateReason(""); }); }}>
              <h4>2. Activate at 0%</h4><p className="ctl-copy">Activation rechecks promotions, policy, quality, and ≥20% cost savings. It does not start traffic.</p>
              <div className="ctl-field"><label htmlFor="pool-activate-reason">Audit reason</label><input id="pool-activate-reason" value={poolActivateReason} onChange={(event) => setPoolActivateReason(event.target.value)} minLength={1} maxLength={280} required /></div>
              <button className="btn" type="submit" disabled={busy || selectedPoolStatus.deployment?.state !== "staged" || selectedPoolStatus.serving !== null}>Activate reviewed epoch</button>
            </form>
            <form className="ctl-form" onSubmit={(event) => { event.preventDefault(); void onPost("/pool-serving/canary", { pool: selectedPool, canary_bps: poolCanaryBps ?? selectedPoolStatus.canaryBps, reason: poolCanaryReason }).then((ok) => { if (ok) { setPoolCanaryReason(""); setPoolCanaryBps(null); } }); }}>
              <h4>3. Set canary</h4><p className="ctl-copy">0 pauses learned traffic immediately. Maximum: 5% of this pool.</p>
              <div className="ctl-field"><label htmlFor="pool-canary-bps">Traffic basis points (0–500)</label><input id="pool-canary-bps" type="number" inputMode="numeric" min={0} max={500} step={1} value={poolCanaryBps ?? selectedPoolStatus.canaryBps} onChange={(event) => setPoolCanaryBps(Number(event.target.value))} required /></div>
              <div className="ctl-field"><label htmlFor="pool-canary-reason">Audit reason</label><input id="pool-canary-reason" value={poolCanaryReason} onChange={(event) => setPoolCanaryReason(event.target.value)} minLength={1} maxLength={280} required /></div>
              <button className="btn btn-primary" type="submit" disabled={busy || selectedPoolStatus.serving === null || ((poolCanaryBps ?? selectedPoolStatus.canaryBps) > 0 && (!selectedPoolStatus.globalEnabled || !status.config.enabled))}>Apply canary limit</button>
            </form>
          </div>
          {selectedPoolStatus.serving !== null && <form className="ctl-confirm" onSubmit={(event) => { event.preventDefault(); if (!window.confirm(`Revert ${selectedPool} learned serving now? Canary traffic will stop.`)) return; void onPost("/pool-serving/revert", { pool: selectedPool, reason: poolRevertReason }).then((ok) => { if (ok) setPoolRevertReason(""); }); }}>
            <div className="ctl-field"><label htmlFor="pool-revert-reason">Revert reason</label><input id="pool-revert-reason" value={poolRevertReason} onChange={(event) => setPoolRevertReason(event.target.value)} minLength={1} maxLength={280} required /></div>
            <button className="btn btn-danger" type="submit" disabled={busy}>Revert named-pool serving</button>
          </form>}
        </>}
      </section>

      <h3 className="ctl-h3">Accepted model promotions</h3>
      {status.promotions.length === 0 ? (
        <p className="ctl-empty">No promoted candidates. Learned routing cannot activate.</p>
      ) : (
        <table className="ctl-table">
          <caption>Promotion evidence and current state</caption>
          <thead>
            <tr>
              <th scope="col">Alias</th>
              <th scope="col">State</th>
              <th scope="col">Evidence</th>
              <th scope="col">Samples</th>
              <th scope="col">Accepted by</th>
            </tr>
          </thead>
          <tbody className="ctl-nums">
            {status.promotions.map((promotion) => (
              <tr key={promotion.alias}>
                <th scope="row">{promotion.alias}</th>
                <td>{promotion.state}</td>
                <td>{promotion.evidenceSource}</td>
                <td>{promotion.evidenceSampleCount}</td>
                <td>{promotion.acceptedPseudonym}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3 className="ctl-h3">Training runs</h3>
      {status.runs.length === 0 ? (
        <p className="ctl-empty">No adaptive runs yet. Triggering creates evidence only.</p>
      ) : (
        <table className="ctl-table">
          <caption>Holdout quality and total cost evidence</caption>
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Pool</th>
              <th scope="col">State</th>
              <th scope="col">Train / holdout</th>
              <th scope="col">Static / learned holdout</th>
              <th scope="col">Cost reduction</th>
              <th scope="col">Segments</th>
            </tr>
          </thead>
          <tbody className="ctl-nums">
            {status.runs.map((run) => (
              <tr key={run.id}>
                <th scope="row" className="ctl-wide">{run.id}</th>
                <td>{run.pool ?? "all"}</td>
                <td>{run.state}{run.rejectionCode === null ? "" : ` · ${run.rejectionCode}`}</td>
                <td>{run.trainCount} / {run.holdoutCount}</td>
                <td>{run.staticHoldoutN} / {run.learnedHoldoutN}</td>
                <td>{run.costReductionBps === null ? "—" : `${(run.costReductionBps / 100).toFixed(1)}%`}</td>
                <td>{run.segmentCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <details className="advanced-config">
      <summary><span><strong>Advanced learning thresholds</strong><small>Sample sizes, holdout, exploration, drift, and retention.</small></span><RouterIcon name="chevron" size={16} /></summary>
      <div className="advanced-config-body"><h3 className="ctl-h3">Adaptive configuration</h3>
      <form
        className="ctl-form"
        onSubmit={(event) => {
          event.preventDefault();
          setConfigError(null);
          let config: unknown;
          try {
            config = JSON.parse(configJson) as unknown;
          } catch {
            setConfigError("Adaptive configuration is not valid JSON.");
            return;
          }
          if (typeof config !== "object" || config === null || Array.isArray(config)) {
            setConfigError("Adaptive configuration must be a JSON object.");
            return;
          }
          void onPost("/config", { ...config, reason: configReason });
        }}
      >
        <div className="ctl-field">
          <label htmlFor="adaptive-config">Strict configuration JSON</label>
          <textarea
            id="adaptive-config"
            name="adaptive-config"
            rows={10}
            value={configJson}
            onChange={(event) => setConfigJson(event.target.value)}
            required
          />
        </div>
        <div className="ctl-field">
          <label htmlFor="adaptive-config-reason">Reason (required)</label>
          <input
            id="adaptive-config-reason"
            name="adaptive-config-reason"
            value={configReason}
            onChange={(event) => setConfigReason(event.target.value)}
            minLength={1}
            maxLength={280}
            required
          />
        </div>
        {configError !== null && <p role="alert" className="ctl-error">{configError}</p>}
        <button type="submit" className="btn" disabled={busy}>Update adaptive config</button>
      </form>
      </div></details>

      <h3 className="ctl-h3">Promotion controls</h3>
      <form
        className="ctl-form"
        onSubmit={(event) => {
          event.preventDefault();
          void onPost("/promotions/accept", {
            pool: promotionPool,
            alias: promotionAlias,
            evidence_source: evidenceSource,
            ...(evidenceSource === "stage4_experiment" ? { evidence_id: evidenceId } : {}),
            reason: promotionReason,
          });
        }}
      >
        <div className="ctl-field"><label htmlFor="promotion-pool">Promotion pool</label><select id="promotion-pool" value={promotionPool} onChange={(event) => setPromotionPool(event.target.value as ModelPool)}><option value="all">All models</option>{(["glm", "openai", "anthropic"] as const).map((pool) => <option key={pool} value={pool}>{MODEL_POOLS[pool].label}</option>)}</select></div>
        <div className="ctl-field">
          <label htmlFor="promotion-alias">Candidate alias</label>
          <input id="promotion-alias" name="promotion-alias" value={promotionAlias} onChange={(event) => setPromotionAlias(event.target.value)} required />
        </div>
        <div className="ctl-field">
          <label htmlFor="promotion-source">Validated evidence source</label>
          <select id="promotion-source" name="promotion-source" value={evidenceSource} onChange={(event) => setEvidenceSource(event.target.value === "shadow_report" ? "shadow_report" : "stage4_experiment")}>
            <option value="stage4_experiment">completed Stage-4 experiment</option>
            <option value="shadow_report">Stage-3 shadow report</option>
          </select>
        </div>
        {evidenceSource === "stage4_experiment" && (
          <div className="ctl-field">
            <label htmlFor="promotion-evidence">Completed experiment ID</label>
            <input id="promotion-evidence" name="promotion-evidence" value={evidenceId} onChange={(event) => setEvidenceId(event.target.value)} required />
          </div>
        )}
        <div className="ctl-field">
          <label htmlFor="promotion-reason">Reason (required)</label>
          <input id="promotion-reason" name="promotion-reason" value={promotionReason} onChange={(event) => setPromotionReason(event.target.value)} minLength={1} maxLength={280} required />
        </div>
        <button type="submit" className="btn" disabled={busy}>Confirm promotion</button>
      </form>

      <form
        className="ctl-confirm"
        onSubmit={(event) => {
          event.preventDefault();
          void onPost("/promotions/retire", { pool: promotionPool, alias: retireAlias, reason: retireReason });
        }}
      >
        <p className="ctl-copy">Retiring a promotion immediately makes its learned routes ineligible.</p>
        <div className="ctl-field">
          <label htmlFor="retire-alias">Alias to retire</label>
          <input id="retire-alias" name="retire-alias" value={retireAlias} onChange={(event) => setRetireAlias(event.target.value)} required />
        </div>
        <div className="ctl-field">
          <label htmlFor="retire-reason">Reason (required)</label>
          <input id="retire-reason" name="retire-reason" value={retireReason} onChange={(event) => setRetireReason(event.target.value)} minLength={1} maxLength={280} required />
        </div>
        <button type="submit" className="btn btn-danger" disabled={busy}>Confirm retirement</button>
      </form>

      <h3 className="ctl-h3">Run and deployment controls</h3>
      <form className="ctl-form" onSubmit={(event) => { event.preventDefault(); void onPost("/runs", { pool: runPool, reason: runReason }); }}>
        <div className="ctl-field"><label htmlFor="run-pool">Training pool</label><select id="run-pool" value={runPool} onChange={(event) => setRunPool(event.target.value as ModelPool)}><option value="all">All models</option>{(["glm", "openai", "anthropic"] as const).map((pool) => <option key={pool} value={pool}>{MODEL_POOLS[pool].label}</option>)}</select></div>
        <div className="ctl-field">
          <label htmlFor="run-reason">Training run reason</label>
          <input id="run-reason" name="run-reason" value={runReason} onChange={(event) => setRunReason(event.target.value)} minLength={1} maxLength={280} required />
        </div>
        <button type="submit" className="btn" disabled={busy}>Trigger bounded training run</button>
      </form>

      <form className="ctl-confirm" onSubmit={(event) => { event.preventDefault(); void onPost("/activate", { run_id: activateRun, reason: activateReason }); }}>
        <p className="ctl-copy">Activation rechecks policy freshness, promotions, holdout quality, and the cost gate.</p>
        <div className="ctl-field">
          <label htmlFor="activate-run">Eligible run ID</label>
          <input id="activate-run" name="activate-run" value={activateRun} onChange={(event) => setActivateRun(event.target.value)} required />
        </div>
        <div className="ctl-field">
          <label htmlFor="activate-reason">Reason (required)</label>
          <input id="activate-reason" name="activate-reason" value={activateReason} onChange={(event) => setActivateReason(event.target.value)} minLength={1} maxLength={280} required />
        </div>
        <button type="submit" className="btn" disabled={busy}>Confirm activation</button>
      </form>

      <form className="ctl-confirm" onSubmit={(event) => { event.preventDefault(); void onPost("/revert", { reason: revertReason }); }}>
        <p className="ctl-copy">Revert returns traffic to the ordinary accepted Stage-2 policy.</p>
        <div className="ctl-field">
          <label htmlFor="revert-reason">Reason (required)</label>
          <input id="revert-reason" name="revert-reason" value={revertReason} onChange={(event) => setRevertReason(event.target.value)} minLength={1} maxLength={280} required />
        </div>
        <button type="submit" className="btn btn-danger" disabled={busy}>Confirm adaptive revert</button>
      </form>

      <form className="ctl-form" onSubmit={(event) => { event.preventDefault(); void onPost("/drift/evaluate", { reason: driftReason }); }}>
        <div className="ctl-field">
          <label htmlFor="drift-reason">Drift evaluation reason</label>
          <input id="drift-reason" name="drift-reason" value={driftReason} onChange={(event) => setDriftReason(event.target.value)} minLength={1} maxLength={280} required />
        </div>
        <button type="submit" className="btn" disabled={busy}>Evaluate drift now</button>
      </form>

      <h3 className="ctl-h3">Adaptive audit</h3>
      {status.audit.length === 0 ? (
        <p className="ctl-empty">No adaptive audit events yet.</p>
      ) : (
        <table className="ctl-table">
          <caption>Adaptive mutations and system reversions</caption>
          <thead><tr><th scope="col">Time</th><th scope="col">Actor</th><th scope="col">Action</th><th scope="col">Target</th><th scope="col">Reason</th></tr></thead>
          <tbody className="ctl-nums">
            {status.audit.map((row) => (
              <tr key={row.id}><td>{new Date(row.createdAt).toISOString()}</td><td>{row.actorPseudonym}</td><td>{row.action}</td><td>{row.targetType}</td><td className="ctl-wide">{row.reason}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function AuditSection({ audit, apiBase }: { audit: AuditRow[]; apiBase: string }) {
  return (
    <section aria-labelledby="audit-heading" className="ctl-card">
      <h2 id="audit-heading" className="ctl-h2">
        Audit history
      </h2>
      <p className="ctl-copy">
        Every mutation records actor pseudonym, action, target, before/after canonical hashes, and
        the operator reason. Secrets and content never appear here.
      </p>
      {audit.length === 0 ? (
        <p className="ctl-empty">No audited mutations yet.</p>
      ) : (
        <table className="ctl-table">
          <caption>Recent audited mutations</caption>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Actor</th>
              <th scope="col">Action</th>
              <th scope="col">Target</th>
              <th scope="col">Before → after</th>
              <th scope="col">Reason</th>
            </tr>
          </thead>
          <tbody className="ctl-nums">
            {audit.map((row) => (
              <tr key={row.id}>
                <td>{new Date(row.createdAt).toISOString()}</td>
                <td>{row.actorPseudonym}</td>
                <td>{row.action}</td>
                <td>
                  {row.targetType} {row.targetId}
                </td>
                <td>
                  {shortHash(row.beforeHash)} → {shortHash(row.afterHash)}
                </td>
                <td className="ctl-wide">{row.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="ctl-hint">
        Full history: <code>GET {apiBase}/v1/admin/audit?limit=100</code>
      </p>
    </section>
  );
}

function CommandExamples({ apiBase }: { apiBase: string }) {
  const examples: Array<[string, string]> = [
    ["Create draft policy", `curl -X POST ${apiBase}/v1/admin/policies -H "Authorization: Bearer $ASR_ADMIN_KEY" -H "content-type: application/json" -d '{"policy":{...},"reason":"draft v3"}'`],
    ["Publish draft", `curl -X POST ${apiBase}/v1/admin/policies/v3/publish -H "Authorization: Bearer $ASR_ADMIN_KEY" -H "content-type: application/json" -d '{"reason":"publish v3"}'`],
    ["Roll back", `curl -X POST ${apiBase}/v1/admin/policies/v2/rollback -H "Authorization: Bearer $ASR_ADMIN_KEY" -H "content-type: application/json" -d '{"reason":"rollback to v2"}'`],
    ["Create experiment", `curl -X POST ${apiBase}/v1/admin/experiments -H "Authorization: Bearer $ASR_ADMIN_KEY" -H "content-type: application/json" -d '{"name":"flash-balance","scope":"request","treatment_policy_version":"v3","allocation_bps":5000,"guardrails":{"schema":1,"minSample":200,"qualityMargin":0.05,"maxErrorRateDelta":0.05,"maxP95RegressionPct":20,"treatmentSpendCapMicrousd":5000000},"reason":"try cheaper route"}'`],
    ["Start experiment", `curl -X POST ${apiBase}/v1/admin/experiments/$EXP_ID/start -H "Authorization: Bearer $ASR_ADMIN_KEY" -H "content-type: application/json" -d '{"reason":"begin"}'`],
    ["Stop experiment", `curl -X POST ${apiBase}/v1/admin/experiments/$EXP_ID/stop -H "Authorization: Bearer $ASR_ADMIN_KEY" -H "content-type: application/json" -d '{"reason":"guardrail review","outcome":"stopped"}'`],
    ["Evaluate guardrails", `curl -X POST ${apiBase}/v1/admin/experiments/$EXP_ID/guardrails/evaluate -H "Authorization: Bearer $ASR_ADMIN_KEY" -H "content-type: application/json" -d '{"reason":"manual guardrail check"}'`],
    ["Guardrail status", `curl ${apiBase}/v1/admin/experiments/$EXP_ID/guardrails -H "Authorization: Bearer $ASR_ADMIN_KEY"`],
    ["Feedback", `curl -X POST ${apiBase}/v1/router/feedback -H "Authorization: Bearer $ASR_FEEDBACK_KEY" -H "content-type: application/json" -d '{"request_id":"req-1","signal_type":"thumbs","reward":0.8,"validator_version":"app-1"}'`],
  ];
  return (
    <section aria-labelledby="commands-heading" className="ctl-card">
      <h2 id="commands-heading" className="ctl-h2">
        Typed API command examples
      </h2>
      <p className="ctl-copy">
        The same operations this page performs, as copyable commands. Never embed the admin key in
        scripts or repositories.
      </p>
      {examples.map(([title, command]) => (
        <details key={title} className="ctl-details">
          <summary>{title}</summary>
          <pre>
            <code>{command}</code>
          </pre>
        </details>
      ))}
    </section>
  );
}

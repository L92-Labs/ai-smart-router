/**
 * Provider wallet and credential visibility for the operator console
 * (ADR-0028/0042 dashboards).
 *
 * The Worker calls vendor wallet/quota endpoints server-side with the
 * matching Worker secrets — credentials never reach the browser.
 * Responses are KV-cached for 60 s (CACHE is non-authoritative by
 * charter) and every provider number is validated before it is
 * returned: provider output is untrusted, and absent fields stay null
 * rather than inferred.
 *
 * Live vendor signals:
 *   - OpenRouter: credits + key cap (USD)
 *   - OpenAI: org costs when the key is Admin (USD trailing spend)
 *   - Mistral: /v1/billing/budget (EUR API + Vibe budgets)
 *   - Z.AI: /api/monitor/usage/quota/limit (coding-plan token windows)
 * Anthropic has no public remaining-balance API for a normal key; the
 * console shows presence only for that lane.
 */
import type { AppEnv } from "../config";
import { validateRouterEnv } from "../env";

export interface OpenRouterCredits {
  /** Wallet total purchased, USD. */
  totalCreditsUsd: number | null;
  /** Wallet lifetime spend, USD. */
  totalUsageUsd: number | null;
  /** Wallet remaining; null when either side is unknown. */
  remainingUsd: number | null;
  /** Per-key spend cap; null = unlimited. */
  keyLimitUsd: number | null;
  keyUsageUsd: number | null;
  keyRemainingUsd: number | null;
  keyLabel: string | null;
}

export interface OpenAiUsage {
  /** Trailing spend window actually reported by the provider (days). */
  windowDays: number;
  totalUsageUsd: number;
  /** Costs data requires an OpenAI Admin secret key; project keys cannot read it. */
  source: "admin_key";
}

export interface MistralBudgetBucket {
  /** Used share of the included budget, 0–100. */
  usedPct: number | null;
  /** Plan initial budget amount in `currency`, when reported. */
  initial: number | null;
  /** Remaining budget amount in `currency`, when reported. */
  remaining: number | null;
  /** Next reset instant (epoch ms), when reported. */
  resetAtMs: number | null;
}

export interface MistralBudget {
  currency: string;
  api: MistralBudgetBucket;
  vibe: MistralBudgetBucket | null;
  paygEnabled: boolean | null;
}

export type ZaiQuotaKind = "session_5h" | "weekly";

export interface ZaiQuotaWindow {
  kind: ZaiQuotaKind;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  pct: number | null;
  resetAtMs: number | null;
}

export interface ZaiQuota {
  windows: readonly ZaiQuotaWindow[];
}

export type ProviderUnavailableReason =
  | "not_configured"
  | "unavailable"
  | "invalid_response"
  | "requires_admin_key"
  | "exhausted";

export interface ProviderCreditsStatus {
  openrouter: OpenRouterCredits | null;
  /** Why the wallet data is absent; null when present. */
  openrouterUnavailableReason: Exclude<ProviderUnavailableReason, "requires_admin_key" | "exhausted"> | null;
  /** OpenAI trailing spend; null unless an Admin key queried the costs API. */
  openaiUsage: OpenAiUsage | null;
  openaiUnavailableReason: Exclude<ProviderUnavailableReason, "exhausted" | "invalid_response"> | null;
  mistralBudget: MistralBudget | null;
  mistralUnavailableReason: Exclude<ProviderUnavailableReason, "requires_admin_key"> | null;
  zaiQuota: ZaiQuota | null;
  zaiUnavailableReason: Exclude<ProviderUnavailableReason, "requires_admin_key"> | null;
  providers: { openrouter: boolean; openai: boolean; anthropic: boolean; zai: boolean; mistral: boolean };
  directLanesEnabled: boolean;
  decisionModel: { enabled: boolean; projects: readonly string[] };
  fetchedAtMs: number;
  cacheHit: boolean;
}

const CACHE_KEY = "admin:provider-credits:v2";
const CACHE_TTL_SECONDS = 60;
const FETCH_TIMEOUT_MS = 5_000;

function boundedNonNeg(value: unknown, digits = 4): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value * 10 ** digits) / 10 ** digits
    : null;
}

function boundedUsd(value: unknown): number | null {
  return boundedNonNeg(value, 4);
}

function boundedPct(value: unknown): number | null {
  const n = boundedNonNeg(value, 2);
  return n === null ? null : Math.min(100, n);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function epochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Accept seconds or milliseconds.
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function creditsFromData(data: Record<string, unknown>): OpenRouterCredits | null {
  const totalCreditsUsd = boundedUsd(data.total_credits);
  const totalUsageUsd = boundedUsd(data.total_usage);
  if (totalCreditsUsd === null && totalUsageUsd === null) return null;
  const keyLimitUsd = "limit" in data ? boundedUsd(data.limit) : null;
  const keyUsageUsd = boundedUsd(data.usage);
  return {
    totalCreditsUsd,
    totalUsageUsd,
    remainingUsd:
      totalCreditsUsd !== null && totalUsageUsd !== null
        ? Math.round((totalCreditsUsd - totalUsageUsd) * 10_000) / 10_000
        : null,
    keyLimitUsd,
    keyUsageUsd,
    keyRemainingUsd:
      keyLimitUsd !== null && keyUsageUsd !== null
        ? Math.round((keyLimitUsd - keyUsageUsd) * 10_000) / 10_000
        : null,
    keyLabel: typeof data.label === "string" ? data.label : null,
  };
}

function parseCredits(raw: unknown): OpenRouterCredits | null {
  const envelope = asObject(raw);
  const data = envelope === null ? null : asObject(envelope.data) ?? envelope;
  return data === null ? null : creditsFromData(data);
}

/** Bounded server-side JSON GET; failures return null (status ignored). */
async function fetchJson(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number | null }> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, status: response.status };
    }
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false, status: null };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Gather provider wallet + credential status. Never throws and never
 * includes credential values; stale KV data is served when the live
 * call fails so the console degrades instead of erroring. The fetch
 * function is injectable for tests (same seam as generation metadata).
 */
export async function providerCreditsStatus(
  env: AppEnv,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderCreditsStatus> {
  const validation = validateRouterEnv(env);
  const providers = validation.ok
    ? {
        openrouter: validation.config.openrouterKeyPresent,
        openai: validation.config.openaiKeyPresent,
        anthropic: validation.config.anthropicKeyPresent,
        zai: validation.config.zaiKeyPresent,
        mistral: validation.config.mistralKeyPresent,
      }
    : { openrouter: false, openai: false, anthropic: false, zai: false, mistral: false };
  const base: ProviderCreditsStatus = {
    openrouter: null,
    openrouterUnavailableReason: providers.openrouter ? null : "not_configured",
    openaiUsage: null,
    openaiUnavailableReason: providers.openai ? null : "not_configured",
    mistralBudget: null,
    mistralUnavailableReason: providers.mistral ? null : "not_configured",
    zaiQuota: null,
    zaiUnavailableReason: providers.zai ? null : "not_configured",
    providers,
    directLanesEnabled: validation.ok ? validation.config.directLanesEnabled : false,
    decisionModel: {
      enabled: env.ROUTER_DECISION_MODEL === "on",
      projects: (env.ROUTER_DECISION_PROJECTS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    },
    fetchedAtMs: Date.now(),
    cacheHit: false,
  };

  // Stale-while-fail for the whole snapshot (v2 includes all lanes).
  const cached = await env.CACHE.get(CACHE_KEY, "json").catch(() => null);
  const cachedObj = asObject(cached);
  if (cachedObj !== null && typeof cachedObj.fetchedAtMs === "number") {
    const restored = restoreCachedSnapshot(cachedObj, base);
    if (restored !== null) {
      return { ...restored, cacheHit: true };
    }
  }

  const [openRouterPart, openAiPart, mistralPart, zaiPart] = await Promise.all([
    openRouterWallet(env, providers.openrouter, signal, fetchImpl),
    openAiTrailingSpend(env, providers.openai, signal, fetchImpl),
    mistralBudgetStatus(env, providers.mistral, signal, fetchImpl),
    zaiQuotaStatus(env, providers.zai, signal, fetchImpl),
  ]);

  const status: ProviderCreditsStatus = {
    ...base,
    ...openRouterPart,
    ...openAiPart,
    ...mistralPart,
    ...zaiPart,
    cacheHit: false,
  };

  void env.CACHE.put(CACHE_KEY, JSON.stringify(status), { expirationTtl: CACHE_TTL_SECONDS }).catch(
    () => undefined,
  );
  return status;
}

function restoreCachedSnapshot(
  cached: Record<string, unknown>,
  base: ProviderCreditsStatus,
): ProviderCreditsStatus | null {
  // Require at least one lane payload or an explicit unavailable reason so
  // we never restore an empty shell as "fresh".
  const hasSignal =
    asObject(cached.openrouter) !== null ||
    asObject(cached.openaiUsage) !== null ||
    asObject(cached.mistralBudget) !== null ||
    asObject(cached.zaiQuota) !== null ||
    typeof cached.openrouterUnavailableReason === "string" ||
    typeof cached.mistralUnavailableReason === "string" ||
    typeof cached.zaiUnavailableReason === "string";
  if (!hasSignal || typeof cached.fetchedAtMs !== "number") return null;
  // Snapshots are written by this module; rehydrate as the same shape.
  const snap = cached as unknown as ProviderCreditsStatus;
  return {
    ...base,
    openrouter: snap.openrouter ?? null,
    openrouterUnavailableReason: snap.openrouterUnavailableReason ?? null,
    openaiUsage: snap.openaiUsage ?? null,
    openaiUnavailableReason: snap.openaiUnavailableReason ?? null,
    mistralBudget: snap.mistralBudget ?? null,
    mistralUnavailableReason: snap.mistralUnavailableReason ?? null,
    zaiQuota: snap.zaiQuota ?? null,
    zaiUnavailableReason: snap.zaiUnavailableReason ?? null,
    providers: snap.providers ?? base.providers,
    directLanesEnabled:
      typeof snap.directLanesEnabled === "boolean" ? snap.directLanesEnabled : base.directLanesEnabled,
    fetchedAtMs: cached.fetchedAtMs,
    cacheHit: true,
  };
}

/** OpenRouter wallet. */
async function openRouterWallet(
  env: AppEnv,
  configured: boolean,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<Pick<ProviderCreditsStatus, "openrouter" | "openrouterUnavailableReason">> {
  if (!configured || typeof env.OPENROUTER_API_KEY !== "string") {
    return { openrouter: null, openrouterUnavailableReason: "not_configured" };
  }

  const [creditsRes, keyRes] = await Promise.all([
    fetchJson(
      "https://openrouter.ai/api/v1/credits",
      { authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
      signal,
      fetchImpl,
    ),
    fetchJson(
      "https://openrouter.ai/api/v1/key",
      { authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
      signal,
      fetchImpl,
    ),
  ]);
  if (!creditsRes.ok) {
    return { openrouter: null, openrouterUnavailableReason: "unavailable" };
  }
  const credits = parseCredits(creditsRes.body);
  if (credits === null) {
    return { openrouter: null, openrouterUnavailableReason: "unavailable" };
  }
  const keyData =
    keyRes.ok ? asObject(asObject(keyRes.body)?.data) : null;
  const merged: OpenRouterCredits =
    keyData === null
      ? credits
      : {
          ...credits,
          keyLimitUsd: "limit" in keyData ? boundedUsd(keyData.limit) : credits.keyLimitUsd,
          keyUsageUsd: boundedUsd(keyData.usage) ?? credits.keyUsageUsd,
          keyLabel: typeof keyData.label === "string" ? keyData.label : credits.keyLabel,
          keyRemainingUsd:
            boundedUsd(keyData.limit) !== null && boundedUsd(keyData.usage) !== null
              ? Math.round((boundedUsd(keyData.limit)! - boundedUsd(keyData.usage)!) * 10_000) / 10_000
              : credits.keyRemainingUsd,
        };
  return { openrouter: merged, openrouterUnavailableReason: null };
}

const OPENAI_COSTS_WINDOW_DAYS = 30;

/**
 * OpenAI trailing spend via the organization costs API. Only an Admin
 * secret key can read it — a project key gets 401/403, which this maps
 * to `requires_admin_key` so the console can say exactly that. Absent
 * numbers stay null; OpenAI is postpaid, so there is no remaining
 * balance to report.
 */
async function openAiTrailingSpend(
  env: AppEnv,
  configured: boolean,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<Pick<ProviderCreditsStatus, "openaiUsage" | "openaiUnavailableReason">> {
  if (!configured || typeof env.OPENAI_API_KEY !== "string") {
    return { openaiUsage: null, openaiUnavailableReason: "not_configured" };
  }
  const startTime = Math.floor((Date.now() - OPENAI_COSTS_WINDOW_DAYS * 86_400_000) / 1000);
  const res = await fetchJson(
    `https://api.openai.com/v1/organization/costs?start_time=${startTime}&limit=180`,
    { authorization: `Bearer ${env.OPENAI_API_KEY}` },
    signal,
    fetchImpl,
  );
  if (!res.ok) {
    const reason =
      res.status === 401 || res.status === 403 ? "requires_admin_key" : "unavailable";
    return { openaiUsage: null, openaiUnavailableReason: reason };
  }
  const body = asObject(res.body);
  const buckets = body === null ? [] : asArray(body.data);
  let total = 0;
  for (const bucket of buckets) {
    const entry = asObject(bucket);
    const amount = entry === null ? null : asObject(entry.amount);
    const value = amount === null ? undefined : amount.value;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) total += value;
  }
  return {
    openaiUsage: {
      windowDays: OPENAI_COSTS_WINDOW_DAYS,
      totalUsageUsd: Math.round(total * 100) / 100,
      source: "admin_key",
    },
    openaiUnavailableReason: null,
  };
}

function parseMistralBucket(raw: unknown): MistralBudgetBucket {
  const obj = asObject(raw);
  if (obj === null) {
    return { usedPct: null, initial: null, remaining: null, resetAtMs: null };
  }
  const usedPct =
    boundedPct(obj.usage_percentage) ??
    boundedPct(obj.used_percentage) ??
    boundedPct(obj.usagePercentage);
  const initial =
    boundedNonNeg(obj.initial_budget, 4) ??
    boundedNonNeg(obj.initialBudget, 4) ??
    boundedNonNeg(obj.limit, 4);
  const remaining =
    boundedNonNeg(obj.remaining_budget, 4) ??
    boundedNonNeg(obj.remainingBudget, 4) ??
    boundedNonNeg(obj.remaining, 4) ??
    boundedNonNeg(obj.credit_balance, 4);
  const resetAtMs =
    epochMs(obj.reset_at) ?? epochMs(obj.resetAt) ?? epochMs(obj.reset_at_ms);
  return { usedPct, initial, remaining, resetAtMs };
}

/** Exported for unit tests. */
export function parseMistralBudget(raw: unknown): MistralBudget | null {
  const root = asObject(raw);
  if (root === null) return null;
  const currency =
    typeof root.currency === "string" && root.currency.length > 0
      ? root.currency
      : typeof asObject(root.api_budget)?.currency === "string"
        ? String(asObject(root.api_budget)!.currency)
        : "EUR";
  const apiRaw = root.api_budget ?? root.apiBudget ?? root;
  const vibeRaw = root.vibe_budget ?? root.vibeBudget ?? null;
  const api = parseMistralBucket(apiRaw);
  // Require at least one numeric signal so an empty 200 body is unavailable.
  if (api.usedPct === null && api.initial === null && api.remaining === null) {
    return null;
  }
  const vibeObj = asObject(vibeRaw);
  const vibe = vibeObj === null ? null : parseMistralBucket(vibeObj);
  const paygEnabled =
    typeof root.payg_enabled === "boolean"
      ? root.payg_enabled
      : typeof root.paygEnabled === "boolean"
        ? root.paygEnabled
        : null;
  return { currency, api, vibe, paygEnabled };
}

async function mistralBudgetStatus(
  env: AppEnv,
  configured: boolean,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<Pick<ProviderCreditsStatus, "mistralBudget" | "mistralUnavailableReason">> {
  if (!configured || typeof env.MISTRAL_API_KEY !== "string") {
    return { mistralBudget: null, mistralUnavailableReason: "not_configured" };
  }
  const res = await fetchJson(
    "https://api.mistral.ai/v1/billing/budget",
    { authorization: `Bearer ${env.MISTRAL_API_KEY}`, accept: "application/json" },
    signal,
    fetchImpl,
  );
  if (!res.ok) {
    return { mistralBudget: null, mistralUnavailableReason: "unavailable" };
  }
  const parsed = parseMistralBudget(res.body);
  if (parsed === null) {
    return { mistralBudget: null, mistralUnavailableReason: "invalid_response" };
  }
  const exhausted =
    (parsed.api.usedPct !== null && parsed.api.usedPct >= 100) ||
    (parsed.api.remaining !== null && parsed.api.remaining <= 0);
  return {
    mistralBudget: parsed,
    mistralUnavailableReason: exhausted ? "exhausted" : null,
  };
}

/** Exported for unit tests. */
export function parseZaiQuota(raw: unknown): ZaiQuota | null {
  const root = asObject(raw);
  const data = root === null ? null : asObject(root.data) ?? root;
  if (data === null) return null;
  const limits = asArray(data.limits);
  const windows: ZaiQuotaWindow[] = [];
  for (const item of limits) {
    const lim = asObject(item);
    if (lim === null) continue;
    const type = typeof lim.type === "string" ? lim.type : "";
    if (type !== "TOKENS_LIMIT" && type !== "tokens_limit") continue;
    const unit = typeof lim.unit === "number" ? lim.unit : null;
    const number = typeof lim.number === "number" ? lim.number : null;
    let kind: ZaiQuotaKind | null = null;
    if (unit === 3 && number === 5) kind = "session_5h";
    else if (unit === 6) kind = "weekly";
    if (kind === null) continue;
    windows.push({
      kind,
      used: boundedNonNeg(lim.currentValue ?? lim.current_value, 0),
      limit: boundedNonNeg(lim.usage, 0),
      remaining: boundedNonNeg(lim.remaining, 0),
      pct: boundedPct(lim.percentage),
      resetAtMs: epochMs(lim.nextResetTime ?? lim.next_reset_time),
    });
  }
  if (windows.length === 0) return null;
  return { windows };
}

async function zaiQuotaStatus(
  env: AppEnv,
  configured: boolean,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<Pick<ProviderCreditsStatus, "zaiQuota" | "zaiUnavailableReason">> {
  if (!configured || typeof env.ZAI_CODING_PLAN_API_KEY !== "string") {
    return { zaiQuota: null, zaiUnavailableReason: "not_configured" };
  }
  const res = await fetchJson(
    "https://api.z.ai/api/monitor/usage/quota/limit",
    {
      authorization: `Bearer ${env.ZAI_CODING_PLAN_API_KEY}`,
      accept: "application/json",
    },
    signal,
    fetchImpl,
  );
  if (!res.ok) {
    return { zaiQuota: null, zaiUnavailableReason: "unavailable" };
  }
  const parsed = parseZaiQuota(res.body);
  if (parsed === null) {
    return { zaiQuota: null, zaiUnavailableReason: "invalid_response" };
  }
  const exhausted = parsed.windows.some(
    (w) =>
      (w.pct !== null && w.pct >= 100) ||
      (w.remaining !== null && w.remaining <= 0),
  );
  return {
    zaiQuota: parsed,
    zaiUnavailableReason: exhausted ? "exhausted" : null,
  };
}

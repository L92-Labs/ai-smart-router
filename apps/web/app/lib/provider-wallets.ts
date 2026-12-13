/**
 * Shared formatting + attention helpers for provider wallet rows
 * (Overview card and Settings → Providers). Pure; no network.
 */
import type { ActivityRow, CreditsStatus, MistralBudget, ZaiQuota } from "./console-types";
import { activityCost, formatUsd } from "./format";
import { laneOf } from "./traffic-flow";

export type WalletTone = "ok" | "low" | "exhausted" | "missing" | "unknown";

export interface WalletRow {
  id: string;
  label: string;
  detail: string;
  configured: boolean;
  tone: WalletTone;
  primary: string;
  secondary: string;
}

function formatReset(ms: number | null): string {
  if (ms === null) return "";
  try {
    return ` · resets ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms))}`;
  } catch {
    return "";
  }
}

function formatEur(amount: number | null, currency: string): string {
  if (amount === null) return "—";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

function formatTokens(n: number | null): string {
  if (n === null) return "—";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function mistralPrimary(budget: MistralBudget): { tone: WalletTone; primary: string; secondary: string } {
  const api = budget.api;
  const pct = api.usedPct;
  const tone: WalletTone =
    pct !== null && pct >= 100 ? "exhausted" : pct !== null && pct >= 80 ? "low" : "ok";
  const primary =
    pct !== null
      ? `API ${pct.toFixed(0)}% used${api.remaining !== null ? ` · ${formatEur(api.remaining, budget.currency)} left` : ""}`
      : api.remaining !== null
        ? `API ${formatEur(api.remaining, budget.currency)} left`
        : "API budget loaded";
  const vibe =
    budget.vibe === null
      ? ""
      : budget.vibe.usedPct !== null
        ? ` · Vibe ${budget.vibe.usedPct.toFixed(0)}% used`
        : "";
  return {
    tone,
    primary: primary + vibe,
    secondary: `included monthly (${budget.currency})${formatReset(api.resetAtMs)}${budget.paygEnabled === true ? " · payg on" : ""}`,
  };
}

function zaiPrimary(quota: ZaiQuota): { tone: WalletTone; primary: string; secondary: string } {
  const weekly = quota.windows.find((w) => w.kind === "weekly");
  const session = quota.windows.find((w) => w.kind === "session_5h");
  const focus = weekly ?? session;
  if (focus === undefined) {
    return { tone: "unknown", primary: "quota loaded", secondary: "coding plan" };
  }
  const pct = focus.pct;
  const tone: WalletTone =
    (pct !== null && pct >= 100) || (focus.remaining !== null && focus.remaining <= 0)
      ? "exhausted"
      : pct !== null && pct >= 80
        ? "low"
        : "ok";
  const label = focus.kind === "weekly" ? "Weekly" : "5h session";
  const primary = `${label} ${pct !== null ? `${pct.toFixed(0)}%` : "—"}${
    focus.remaining !== null ? ` · ${formatTokens(focus.remaining)} left` : ""
  }`;
  const other =
    focus.kind === "weekly" && session !== undefined && session.pct !== null
      ? ` · 5h ${session.pct.toFixed(0)}%`
      : "";
  return {
    tone,
    primary: primary + other,
    secondary: `coding-plan points${formatReset(focus.resetAtMs)}`,
  };
}

/** Build one wallet row per provider lane from `/admin/credits`. */
export function buildWalletRows(credits: CreditsStatus | null): WalletRow[] {
  if (credits === null) {
    return [
      "openrouter",
      "openai",
      "anthropic",
      "zai",
      "mistral",
    ].map((id) => ({
      id,
      label: id,
      detail: "Loading…",
      configured: false,
      tone: "unknown" as const,
      primary: "—",
      secondary: "",
    }));
  }

  const rows: WalletRow[] = [];

  {
    const configured = credits.providers.openrouter;
    const wallet = credits.openrouter;
    let tone: WalletTone = "missing";
    let primary = "—";
    let secondary = "fail-safe lane";
    if (!configured) {
      primary = "not configured";
      tone = "missing";
    } else if (wallet !== null) {
      const rem = wallet.remainingUsd;
      tone = rem !== null && rem < 5 ? "low" : rem !== null && rem <= 0 ? "exhausted" : "ok";
      primary = `wallet ${formatUsd(wallet.remainingUsd)} left of ${formatUsd(wallet.totalCreditsUsd)}`;
      secondary = `spent ${formatUsd(wallet.totalUsageUsd)}${
        wallet.keyLimitUsd !== null
          ? ` · key cap ${formatUsd(wallet.keyLimitUsd)} (${formatUsd(wallet.keyRemainingUsd)} left)`
          : ""
      }`;
    } else {
      tone = "unknown";
      primary = (credits.openrouterUnavailableReason ?? "unavailable").replaceAll("_", " ");
    }
    rows.push({
      id: "openrouter",
      label: "OpenRouter",
      detail: "Fail-safe lane and wallet",
      configured,
      tone,
      primary,
      secondary,
    });
  }

  {
    const configured = credits.providers.openai;
    let tone: WalletTone = configured ? "ok" : "missing";
    let primary = "—";
    let secondary = "postpaid · no remaining balance";
    if (!configured) {
      primary = "not configured";
    } else if (credits.openaiUsage !== null) {
      primary = `trailing ${credits.openaiUsage.windowDays}-day spend $${credits.openaiUsage.totalUsageUsd.toFixed(2)}`;
      secondary = "org costs (Admin key)";
    } else {
      tone = "unknown";
      const reason = credits.openaiUnavailableReason ?? "unavailable";
      primary = reason.replaceAll("_", " ");
      if (reason === "requires_admin_key") {
        secondary = "project keys cannot read org costs — spend still bills OpenAI";
      }
    }
    rows.push({
      id: "openai",
      label: "OpenAI direct",
      detail: "GPT models via gateway (tool traffic uses OpenRouter)",
      configured,
      tone,
      primary,
      secondary,
    });
  }

  {
    const configured = credits.providers.anthropic;
    rows.push({
      id: "anthropic",
      label: "Anthropic direct",
      detail: "Claude models via gateway (Messages translation)",
      configured,
      tone: configured ? "ok" : "missing",
      primary: configured ? "configured · no public balance API" : "not configured",
      secondary: "postpaid — check console.anthropic.com for credits",
    });
  }

  {
    const configured = credits.providers.zai;
    let tone: WalletTone = configured ? "unknown" : "missing";
    let primary = "—";
    let secondary = "GLM Coding Plan";
    if (!configured) {
      primary = "not configured";
    } else if (credits.zaiQuota !== null) {
      const parsed = zaiPrimary(credits.zaiQuota);
      tone = credits.zaiUnavailableReason === "exhausted" ? "exhausted" : parsed.tone;
      primary = parsed.primary;
      secondary = parsed.secondary;
    } else {
      primary = (credits.zaiUnavailableReason ?? "unavailable").replaceAll("_", " ");
    }
    rows.push({
      id: "zai",
      label: "Z.AI GLM Coding Plan",
      detail: "GLM models (max reasoning pinned) via direct plan endpoint",
      configured,
      tone,
      primary,
      secondary,
    });
  }

  {
    const configured = credits.providers.mistral;
    let tone: WalletTone = configured ? "unknown" : "missing";
    let primary = "—";
    let secondary = "platform API allowance";
    if (!configured) {
      primary = "not configured";
    } else if (credits.mistralBudget !== null) {
      const parsed = mistralPrimary(credits.mistralBudget);
      tone = credits.mistralUnavailableReason === "exhausted" ? "exhausted" : parsed.tone;
      primary = parsed.primary;
      secondary = parsed.secondary;
    } else {
      primary = (credits.mistralUnavailableReason ?? "unavailable").replaceAll("_", " ");
    }
    rows.push({
      id: "mistral",
      label: "Mistral platform",
      detail: "Mistral + hosted GLM via gateway",
      configured,
      tone,
      primary,
      secondary,
    });
  }

  return rows;
}

/** Router-observed spend by lane from the already-loaded activity window. */
export function routerSpendByLane(
  activity: readonly ActivityRow[],
): Record<string, { spendUsd: number; requests: number; errors: number }> {
  const out: Record<string, { spendUsd: number; requests: number; errors: number }> = {};
  for (const row of activity) {
    const lane = laneOf(row);
    const bucket = out[lane] ?? { spendUsd: 0, requests: 0, errors: 0 };
    bucket.requests += 1;
    bucket.spendUsd += activityCost(row);
    if (row.status >= 400 || (row.upstreamStatus !== null && row.upstreamStatus >= 400)) {
      bucket.errors += 1;
    }
    out[lane] = bucket;
  }
  return out;
}

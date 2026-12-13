/**
 * "Needs attention" items for the Overview. Each item is derived from data
 * the console already loads and carries actions that open the place where
 * the operator can act on it. Pure, so thresholds stay testable.
 */
import type { ActivityRow, CatalogStatusResponse, CreditsStatus, ExperimentRow, GuardrailStatus } from "./console-types";
import { isProblem, outcomeLabel } from "./format";
import { laneLabel, laneOf, modeOf } from "./traffic-flow";

export type AttentionTarget =
  | { kind: "request"; requestId: string }
  | { kind: "requests"; view: "requests" | "errors" | "fallbacks" }
  | { kind: "routing" }
  | { kind: "experiments" }
  | { kind: "playground" }
  | { kind: "settings"; tab: "providers" | "connect" };

export interface AttentionAction {
  label: string;
  target: AttentionTarget;
}

export interface AttentionItem {
  id: string;
  tone: "error" | "warning" | "info";
  title: string;
  detail: string;
  actions: AttentionAction[];
}

export interface AttentionInput {
  activity: readonly ActivityRow[];
  catalog: CatalogStatusResponse | null;
  credits: CreditsStatus | null;
  guardrail: GuardrailStatus | null;
  runningExperiment: ExperimentRow | null;
}

export const LOW_CREDIT_USD = 5;

export function deriveAttention({ activity, catalog, credits, guardrail, runningExperiment }: AttentionInput): AttentionItem[] {
  const items: AttentionItem[] = [];

  if (credits?.openrouterUnavailableReason === "not_configured") {
    items.push({
      id: "openrouter-missing",
      tone: "error",
      title: "No OpenRouter credential on this environment",
      detail: "OpenRouter is the fail-safe lane; without it, requests that need it fail.",
      actions: [{ label: "View providers", target: { kind: "settings", tab: "providers" } }],
    });
  }

  const failed = activity.filter(isProblem);
  if (failed.length > 0) {
    const latest = failed[0];
    const what = outcomeLabel(latest) === "cancelled" ? `${latest.modelAlias} was cancelled` : `${latest.modelAlias} returned ${latest.upstreamStatus ?? latest.status}`;
    items.push({
      id: "failed-requests",
      tone: "error",
      title: failed.length === 1 ? `1 request did not complete — ${what}` : `${failed.length} requests did not complete — latest: ${what}`,
      detail: `${modeOf(latest)} · ${laneLabel(laneOf(latest))}${latest.errorCode === null ? "" : ` · ${latest.errorCode}`}`,
      actions: [
        { label: "Open request", target: { kind: "request", requestId: latest.id } },
        ...(failed.length > 1 ? [{ label: `Show all ${failed.length}`, target: { kind: "requests", view: "errors" } } satisfies AttentionAction] : []),
      ],
    });
  }

  if (runningExperiment !== null && guardrail?.decision.decision === "stop") {
    items.push({
      id: "guardrail-stop",
      tone: "error",
      title: `Experiment ${runningExperiment.name} breached its guardrails`,
      detail: guardrail.decision.breached.join(", ") || "Guardrail evaluation recommends stopping.",
      actions: [{ label: "Review experiment", target: { kind: "experiments" } }],
    });
  }

  const remaining = credits?.openrouter?.remainingUsd ?? null;
  if (remaining !== null && remaining < LOW_CREDIT_USD) {
    items.push({
      id: "openrouter-low",
      tone: "warning",
      title: `OpenRouter credit is low: $${remaining.toFixed(2)} left`,
      detail: "When it runs out, every request that reaches the fail-safe lane fails.",
      actions: [{ label: "View providers", target: { kind: "settings", tab: "providers" } }],
    });
  }

  if (credits?.zaiUnavailableReason === "exhausted" || (credits?.zaiQuota?.windows.some((w) => (w.pct ?? 0) >= 100 || (w.remaining ?? 1) <= 0) ?? false)) {
    items.push({
      id: "zai-exhausted",
      tone: "warning",
      title: "Z.AI coding-plan quota is exhausted",
      detail: "GLM traffic will fall back to OpenRouter (or Mistral when the plan key is absent) until the window resets.",
      actions: [{ label: "View providers", target: { kind: "settings", tab: "providers" } }],
    });
  }

  if (credits?.mistralUnavailableReason === "exhausted" || (credits?.mistralBudget?.api.usedPct !== null && (credits?.mistralBudget?.api.usedPct ?? 0) >= 100)) {
    items.push({
      id: "mistral-exhausted",
      tone: "warning",
      title: "Mistral API included budget is exhausted",
      detail: "Mistral-lane requests fail over to OpenRouter until the monthly allowance resets or pay-as-you-go covers them.",
      actions: [{ label: "View providers", target: { kind: "settings", tab: "providers" } }],
    });
  }

  const unavailable = catalog?.snapshot?.entries.filter((entry) => !entry.available) ?? [];
  if (unavailable.length > 0) {
    items.push({
      id: "catalog-unavailable",
      tone: "warning",
      title: unavailable.length === 1 ? `${unavailable[0].alias} is unavailable upstream` : `${unavailable.length} models are unavailable upstream`,
      detail: "The router skips unavailable models; check the routes that depend on them.",
      actions: [{ label: "Review catalog", target: { kind: "routing" } }],
    });
  }

  const fellBack = activity.filter((row) => row.fallbackCount > 0);
  if (activity.length >= 10 && fellBack.length / activity.length > 0.1) {
    items.push({
      id: "fallbacks",
      tone: "warning",
      title: `${fellBack.length} of ${activity.length} requests needed a fallback`,
      detail: "Each fallback adds latency; the first-choice lane may be degraded.",
      actions: [{ label: "Show fallbacks", target: { kind: "requests", view: "fallbacks" } }],
    });
  }

  const drifted = catalog?.snapshot?.entries.filter((entry) => entry.pricingChanged || entry.limitsReduced) ?? [];
  if (drifted.length > 0) {
    items.push({
      id: "catalog-drift",
      tone: "info",
      title: drifted.length === 1 ? `Catalog price or limits changed for ${drifted[0].alias}` : `Catalog price or limits changed for ${drifted.length} models`,
      detail: "Cost estimates follow the catalog; review before relying on spend numbers.",
      actions: [{ label: "Review catalog", target: { kind: "routing" } }],
    });
  }

  if (catalog !== null && (catalog.stale || catalog.snapshot === null)) {
    items.push({
      id: "catalog-stale",
      tone: "info",
      title: catalog.snapshot === null ? "Model catalog has not synced yet" : "Model catalog is stale",
      detail: "Availability and price checks use the last good snapshot.",
      actions: [{ label: "Review catalog", target: { kind: "routing" } }],
    });
  }

  if (activity.length === 0) {
    items.push({
      id: "no-traffic",
      tone: "info",
      title: "No requests yet",
      detail: "Point an agent at the router's OpenAI-compatible base URL to see traffic here.",
      actions: [{ label: "Connect an agent", target: { kind: "settings", tab: "connect" } }],
    });
  }

  return items;
}

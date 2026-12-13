/**
 * Static baseline policy (Stage 1) plus the global kill switch.
 *
 * Stage 1 has exactly one routing behavior: every request resolves to a
 * concrete catalog route from the project's static configuration. The
 * portable `auto` and three `auto:*` modes are accepted and deterministically mapped to the
 * project's static default; the kill switch forces every `auto:*`
 * request to the static baseline regardless of configuration. No
 * scoring, affinity, or fallback selection exists yet (Stages 2+).
 */
import { AUTO_ALIASES, STATIC_BASELINE_SELECTOR } from "@ai-smart-router/shared";
import type { CatalogEntry, ModelCatalog } from "../catalog/catalog";
import { RouterError } from "../errors";

export const STATIC_POLICY_VERSION = "static-1";

export type RouteReason =
  | "static_baseline"
  | "stage1_auto_alias_static"
  | "kill_switch_static"
  | "explicit_model";

export interface ResolvedRoute {
  alias: string;
  entry: CatalogEntry;
  reason: RouteReason;
  policyVersion: string;
}

export interface RouteRequest {
  requestedModel: string;
  killSwitch: boolean;
  allowlist: ReadonlySet<string>;
  /** Concrete alias the project pins for static/auto resolution. */
  projectDefaultAlias: string;
  catalog: ModelCatalog;
}

function isAutoAlias(model: string): boolean {
  return (AUTO_ALIASES as readonly string[]).includes(model);
}

function eligibleAlias(
  candidate: string,
  allowlist: ReadonlySet<string>,
  catalog: ModelCatalog,
): string | null {
  const entry = catalog.byAlias(candidate);
  if (entry === undefined || entry.status !== "enabled" || entry.capabilities.chat !== true) {
    return null;
  }
  return allowlist.has(candidate) ? candidate : null;
}

/**
 * Resolve a requested model selector to a concrete catalog route.
 * Deterministic and pure: same inputs, same route, same reason — and it
 * throws typed RouterErrors for every denial path.
 */
export function resolveRoute(req: RouteRequest): ResolvedRoute {
  const { requestedModel, killSwitch, allowlist, projectDefaultAlias, catalog } = req;

  if (killSwitch || isAutoAlias(requestedModel) || requestedModel === STATIC_BASELINE_SELECTOR) {
    // Kill switch outranks the project default: baseline first, then the
    // configured default if the baseline is not allowlisted, else fail closed.
    const ordered = killSwitch
      ? [catalog.baselineAlias, projectDefaultAlias]
      : [projectDefaultAlias, catalog.baselineAlias];

    let chosen: string | null = null;
    for (const candidate of ordered) {
      chosen = eligibleAlias(candidate, allowlist, catalog);
      if (chosen !== null) break;
    }
    if (chosen === null) {
      throw new RouterError(
        "router_policy_denied",
        "no allowlisted static route is available for this project",
      );
    }
    const reason: RouteReason = killSwitch
      ? "kill_switch_static"
      : requestedModel === STATIC_BASELINE_SELECTOR
        ? "static_baseline"
        : "stage1_auto_alias_static";
    return {
      alias: chosen,
      entry: catalog.byAlias(chosen) as CatalogEntry,
      reason,
      policyVersion: STATIC_POLICY_VERSION,
    };
  }

  // Concrete catalog alias.
  const entry = catalog.byAlias(requestedModel);
  if (entry === undefined) {
    throw new RouterError("router_model_unknown", "requested model is not in the catalog");
  }
  if (entry.status !== "enabled" || entry.capabilities.chat !== true) {
    throw new RouterError("router_policy_denied", "requested model is not routable");
  }
  if (!allowlist.has(requestedModel)) {
    throw new RouterError("router_policy_denied", "requested model is not allowed for this project");
  }
  return {
    alias: requestedModel,
    entry,
    reason: "explicit_model",
    policyVersion: STATIC_POLICY_VERSION,
  };
}

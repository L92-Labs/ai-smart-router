/** Project-owned OpenRouter endpoint-routing controls (ADR-0016). */

export const PROVIDER_ROUTING_SCHEMA = 1 as const;

export const PROVIDER_ROUTING_MODES = [
  "balanced",
  "lowest_cost",
  "fastest_ttft",
  "highest_throughput",
  "pinned",
] as const;

export type ProviderRoutingMode = (typeof PROVIDER_ROUTING_MODES)[number];
export type ProviderDataCollection = "allow" | "deny";

export interface ProviderRoutingConfig {
  schema: 1;
  mode: ProviderRoutingMode;
  pinnedProvider: string | null;
  allowFallbacks: boolean;
  zdr: boolean;
  dataCollection: ProviderDataCollection;
  /** Prefer endpoints whose rolling p90 time-to-first-token is below this. */
  preferredMaxLatencySeconds: number | null;
  /** Prefer endpoints whose rolling p50 generation throughput is above this. */
  preferredMinThroughput: number | null;
}

export const DEFAULT_PROVIDER_ROUTING_CONFIG: ProviderRoutingConfig = {
  schema: PROVIDER_ROUTING_SCHEMA,
  mode: "balanced",
  pinnedProvider: null,
  allowFallbacks: true,
  zdr: false,
  dataCollection: "allow",
  preferredMaxLatencySeconds: 3,
  preferredMinThroughput: null,
};

export interface ProviderRoutingConfigRow {
  mode: string;
  pinnedProvider: string | null;
  allowFallbacks: boolean;
  zdr: boolean;
  dataCollection: string;
  preferredMaxLatencySeconds: number | null;
  preferredMinThroughput: number | null;
}

const PROVIDER_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseProviderRoutingConfig(value: unknown): ProviderRoutingConfig | null {
  if (!isPlainObject(value)) return null;
  const allowed = [
    "mode",
    "pinnedProvider",
    "allowFallbacks",
    "zdr",
    "dataCollection",
    "preferredMaxLatencySeconds",
    "preferredMinThroughput",
  ] as const;
  if (Object.keys(value).some((key) => !(allowed as readonly string[]).includes(key))) {
    return null;
  }
  if (
    typeof value.mode !== "string" ||
    !(PROVIDER_ROUTING_MODES as readonly string[]).includes(value.mode) ||
    typeof value.allowFallbacks !== "boolean" ||
    typeof value.zdr !== "boolean" ||
    (value.dataCollection !== "allow" && value.dataCollection !== "deny")
  ) {
    return null;
  }
  const pinnedProvider = value.pinnedProvider;
  const preferredMaxLatencySeconds = value.preferredMaxLatencySeconds === undefined ? null : value.preferredMaxLatencySeconds;
  const preferredMinThroughput = value.preferredMinThroughput === undefined ? null : value.preferredMinThroughput;
  if (pinnedProvider !== null && (typeof pinnedProvider !== "string" || !PROVIDER_SLUG_RE.test(pinnedProvider))) {
    return null;
  }
  if (preferredMaxLatencySeconds !== null && (
    typeof preferredMaxLatencySeconds !== "number" ||
    !Number.isFinite(preferredMaxLatencySeconds) ||
    preferredMaxLatencySeconds < 0.1 ||
    preferredMaxLatencySeconds > 60
  )) return null;
  if (preferredMinThroughput !== null && (
    typeof preferredMinThroughput !== "number" ||
    !Number.isFinite(preferredMinThroughput) ||
    preferredMinThroughput < 1 ||
    preferredMinThroughput > 10_000
  )) return null;
  if (value.mode === "pinned" && pinnedProvider === null) return null;
  if (value.mode !== "pinned" && pinnedProvider !== null) return null;
  return {
    schema: PROVIDER_ROUTING_SCHEMA,
    mode: value.mode as ProviderRoutingMode,
    pinnedProvider,
    allowFallbacks: value.mode === "pinned" ? false : value.allowFallbacks,
    zdr: value.zdr,
    dataCollection: value.dataCollection,
    preferredMaxLatencySeconds: value.mode === "pinned" ? null : preferredMaxLatencySeconds,
    preferredMinThroughput: value.mode === "pinned" ? null : preferredMinThroughput,
  };
}

export function parseProviderRoutingRow(row: ProviderRoutingConfigRow): ProviderRoutingConfig {
  return parseProviderRoutingConfig({
    mode: row.mode,
    pinnedProvider: row.pinnedProvider,
    allowFallbacks: row.allowFallbacks,
    zdr: row.zdr,
    dataCollection: row.dataCollection,
    preferredMaxLatencySeconds: row.preferredMaxLatencySeconds,
    preferredMinThroughput: row.preferredMinThroughput,
  }) ?? DEFAULT_PROVIDER_ROUTING_CONFIG;
}

/** Convert project policy into OpenRouter's server-owned `provider` object. */
export function openRouterProviderPreferences(
  config: ProviderRoutingConfig,
  requireParameters: boolean,
): Record<string, unknown> {
  const provider: Record<string, unknown> = {
    allow_fallbacks: config.mode === "pinned" ? false : config.allowFallbacks,
    data_collection: config.dataCollection,
  };
  if (requireParameters) provider.require_parameters = true;
  if (config.zdr) provider.zdr = true;
  if (config.preferredMaxLatencySeconds !== null) {
    provider.preferred_max_latency = { p90: config.preferredMaxLatencySeconds };
  }
  if (config.preferredMinThroughput !== null) {
    provider.preferred_min_throughput = { p50: config.preferredMinThroughput };
  }
  if (config.mode === "lowest_cost") provider.sort = "price";
  if (config.mode === "fastest_ttft") provider.sort = "latency";
  if (config.mode === "highest_throughput") provider.sort = "throughput";
  if (config.mode === "pinned" && config.pinnedProvider !== null) {
    provider.order = [config.pinnedProvider];
    provider.only = [config.pinnedProvider];
  }
  return provider;
}

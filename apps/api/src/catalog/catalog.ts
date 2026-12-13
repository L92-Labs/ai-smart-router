/**
 * Static model catalog (Stage 1). The catalog is compiled into the
 * Worker: aliases are stable public identifiers, provider routes point
 * at the OpenRouter-through-AI-Gateway pool, and cost/capability
 * metadata is provisional operator configuration pending production
 * evidence (PRD §17 open decisions, ADR-0007).
 */
export interface CatalogCost {
  /** Provisional USD per million tokens (input / output). */
  inputUsdPerMtok: number;
  outputUsdPerMtok: number;
  /** Provider-owned billed/context prompt envelope not present in caller content. */
  inputTokenOverhead?: number;
  /** Long-context pricing applies to the whole request at this input threshold. */
  longContext?: { inputTokens: number; inputUsdPerMtok: number; outputUsdPerMtok: number };
}

export type CatalogReasoningEffort = "medium" | "high" | "max";

/**
 * Z.AI GLM-5.3 reasoning effort levels (ADR-0030). The provider exposes
 * exactly `low | high | max`; GLM-5.3-family reasoning is always enabled
 * (`thinking.type` only accepts `"enabled"`).
 */
export type ZaiReasoningEffort = "low" | "high" | "max";

export interface CatalogRequestPreset {
  /** Catalog-owned OpenRouter reasoning controls; callers cannot override them. */
  reasoning?: { effort: CatalogReasoningEffort };
}

export interface CatalogEntry {
  alias: string;
  displayName: string;
  status: "enabled" | "disabled";
  modality: "text";
  provider: {
    provider: "openrouter";
    upstreamModel: string;
    requestPreset?: CatalogRequestPreset;
    /**
     * Direct provider lanes (ADR-0028/0030): native model ids per
     * provider key that the operator may configure as Worker secrets.
     * Absent means the alias is OpenRouter-only. Lane selection still
     * requires the secret to be present and the request to satisfy the
     * lane's feature support; OpenRouter remains the fail-safe route.
     */
    lanes?: {
      openai?: string;
      anthropic?: string;
      /** Z.AI GLM Coding Plan lane (OpenAI-compatible surface). */
      zai?: string;
      /** Mistral platform lane (ADR-0039; OpenAI-compatible via AI Gateway). */
      mistral?: string;
    };
    /**
     * Z.AI lane reasoning preset (ADR-0030). GLM-5.3 always reasons;
     * this pins `reasoning_effort` (and `thinking.type: "enabled"`)
     * on the coding-plan lane only — the OpenRouter lane keeps its
     * provider-default preset so its contract is unchanged.
     */
    zaiReasoningEffort?: ZaiReasoningEffort;
  };
  capabilities: {
    chat: boolean;
    tools: boolean;
    structuredOutputs: boolean;
    contextWindow: number;
    maxOutputTokens: number;
  };
  cost: CatalogCost;
}

export interface ModelCatalog {
  version: string;
  releasedAtMs: number;
  baselineAlias: string;
  entries: readonly CatalogEntry[];
  byAlias(alias: string): CatalogEntry | undefined;
  enabledEntries(): readonly CatalogEntry[];
}

export const STATIC_CATALOG_VERSION = "catalog-8";
export const STATIC_CATALOG_RELEASED_AT_MS = Date.UTC(2026, 10, 22);
export const BASELINE_ALIAS = "glm-5.3";

/**
 * Provisional operator evidence source category (updated 2026-11-05):
 * provider/model listing + pricing pages, not production telemetry.
 */
export const PROVISIONAL_EVIDENCE_SOURCE = "provider-listing-pricing-pages-2026-11-05";

/** Input is already billed-token count; do not add the envelope twice. */
export function catalogCostUsd(entry: CatalogEntry, inputTokens: number, outputTokens: number): number {
  const tier = entry.cost.longContext;
  const rates = tier !== undefined && inputTokens >= tier.inputTokens ? tier : entry.cost;
  return (inputTokens * rates.inputUsdPerMtok + outputTokens * rates.outputUsdPerMtok) / 1_000_000;
}

function poolModel(alias: string, displayName: string, vendor: "openai" | "anthropic",
  input: number, output: number, contextWindow: number, maxOutputTokens: number,
  longContext?: CatalogCost["longContext"]): CatalogEntry {
  return {
    alias, displayName, status: "enabled", modality: "text",
    provider: {
      provider: "openrouter",
      upstreamModel: `${vendor}/${alias}`,
      // ADR-0028: the same alias may serve on the vendor's direct lane
      // when its Worker secret is configured. Anthropic native model ids
      // hyphenate point releases (`claude-opus-5.5` → `claude-opus-5-5`).
      lanes:
        vendor === "openai"
          ? { openai: alias }
          : { anthropic: alias.replace(/\.(\d+)$/, "-$1") },
    },
    capabilities: { chat: true, tools: true, structuredOutputs: true, contextWindow, maxOutputTokens },
    cost: { inputUsdPerMtok: input, outputUsdPerMtok: output, ...(longContext ? { longContext } : {}) },
  };
}

function mistralModel(
  alias: string,
  displayName: string,
  openRouterSlug: string,
  mistralId: string,
  input: number, output: number, contextWindow: number, maxOutputTokens: number,
): CatalogEntry {
  return {
    alias, displayName, status: "enabled", modality: "text",
    provider: {
      provider: "openrouter",
      upstreamModel: `mistralai/${openRouterSlug}`,
      // ADR-0039: Mistral-native chat models serve on the mistral lane
      // (AI Gateway mount, OpenAI-compatible surface) with OpenRouter
      // as the fail-safe route.
      lanes: { mistral: mistralId },
    },
    capabilities: { chat: true, tools: true, structuredOutputs: true, contextWindow, maxOutputTokens },
    cost: { inputUsdPerMtok: input, outputUsdPerMtok: output },
  };
}

function gptSolPreset(
  alias: string,
  displayName: string,
  upstreamModel: "openai/gpt-6.2-sol" | "openai/gpt-6.2-sol-pro",
  effort: CatalogReasoningEffort,
  inputTokenOverhead = 0,
): CatalogEntry {
  return {
    alias,
    displayName,
    status: "enabled",
    modality: "text",
    provider: {
      provider: "openrouter",
      upstreamModel,
      requestPreset: { reasoning: { effort } },
      // ADR-0028: OpenAI-native id strips the `openai/` prefix; the
      // effort preset translates to `reasoning_effort` on the direct lane.
      lanes: { openai: upstreamModel.slice("openai/".length) },
    },
    capabilities: {
      chat: true,
      tools: true,
      structuredOutputs: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
    },
    // OpenRouter list price verified 2026-11-22 (gpt-6.2-sol / sol-pro).
    cost: {
      inputUsdPerMtok: 2,
      outputUsdPerMtok: 10,
      inputTokenOverhead,
      longContext: { inputTokens: 272_000, inputUsdPerMtok: 4, outputUsdPerMtok: 15 },
    },
  };
}

/**
 * Provisional Stage 1 pool. Values are configuration, not fact: pricing
 * and limits must be replaced with operator-verified numbers before any
 * budget math depends on them.
 */
const STAGE1_ENTRIES: readonly CatalogEntry[] = [
  // OpenRouter model metadata verified 2026-11-22 (gpt-6.2-sol/astra live;
  // Luna + Terra kept on current OR ids).
  // No invented effort presets.
  poolModel("gpt-6-luna", "GPT-6 Luna", "openai", 0.1, 0.5, 1_050_000, 128_000,
    { inputTokens: 272_000, inputUsdPerMtok: 0.2, outputUsdPerMtok: 0.75 }),
  poolModel("gpt-6.1-terra", "GPT-6.1 Terra", "openai", 1, 5, 1_050_000, 128_000,
    { inputTokens: 272_000, inputUsdPerMtok: 2, outputUsdPerMtok: 7.5 }),
  poolModel("gpt-6.2-astra", "GPT-6.2 Astra", "openai", 8, 40, 1_050_000, 128_000,
    { inputTokens: 272_000, inputUsdPerMtok: 16, outputUsdPerMtok: 60 }),
  poolModel("claude-haiku-4.5", "Claude Haiku 4.5", "anthropic", 1, 5, 200_000, 64_000),
  poolModel("claude-sonnet-5", "Claude Sonnet 5", "anthropic", 2, 10, 1_000_000, 128_000),
  poolModel("claude-opus-5.5", "Claude Opus 5.5", "anthropic", 4, 20, 1_000_000, 128_000),
  poolModel("claude-fable-5.1", "Claude Fable 5.1", "anthropic", 10, 50, 1_000_000, 128_000),
  {
    alias: "glm-5.3",
    displayName: "GLM-5.3",
    status: "enabled",
    modality: "text",
    provider: {
      provider: "openrouter",
      upstreamModel: "z-ai/glm-5.3",
      // ADR-0030: GLM-5.3 always reasons; the coding-plan lane pins max
      // effort (the provider default) unless operators lower it.
      // ADR-0039: Mistral's platform hosts GLM 5.3 as a third-party
      // model, so the alias gains a mistral fallback lane.
      lanes: { zai: "glm-5.3", mistral: "zai-glm-5-3" },
      zaiReasoningEffort: "max",
    },
    capabilities: {
      chat: true,
      tools: true,
      structuredOutputs: true,
      contextWindow: 1_048_576,
      maxOutputTokens: 131_072,
    },
    cost: { inputUsdPerMtok: 1.4, outputUsdPerMtok: 4.4 },
  },
  {
    alias: "glm-5.3-flash",
    displayName: "GLM-5.3 Flash",
    status: "enabled",
    modality: "text",
    provider: {
      provider: "openrouter",
      upstreamModel: "z-ai/glm-5.3-flash",
      // ADR-0030: flash serves deep reasoning on the plan lane too —
      // the operator's flat subscription makes max-effort flash the
      // value route; OpenRouter keeps provider defaults.
      // ADR-0039: Mistral-hosted fallback lane for the flash alias.
      lanes: { zai: "glm-5.3-flash", mistral: "zai-glm-5-3-flash" },
      zaiReasoningEffort: "max",
    },
    capabilities: {
      chat: true,
      tools: true,
      structuredOutputs: true,
      contextWindow: 1_310_720,
      maxOutputTokens: 131_072,
    },
    // Standard list price. Temporary promotional discounts are excluded.
    cost: { inputUsdPerMtok: 0.15, outputUsdPerMtok: 0.5 },
  },
  {
    alias: "claude-fable-5",
    displayName: "Claude Fable 5",
    status: "enabled",
    modality: "text",
    provider: { provider: "openrouter", upstreamModel: "anthropic/claude-fable-5" },
    capabilities: {
      chat: true,
      tools: true,
      structuredOutputs: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    },
    cost: { inputUsdPerMtok: 10, outputUsdPerMtok: 50 },
  },
  // Mistral platform (ADR-0039). Native ids and pricing from
  // docs.mistral.ai model/pricing pages, 2026-11-05; output ceilings
  // are provisional (16,384) until live telemetry measures them.
  mistralModel("mistral-large-4", "Mistral Large 4", "mistral-large-4-0", "mistral-large-4",
    0.7, 2.1, 1_048_576, 16_384),
  mistralModel("mistral-small-4", "Mistral Small 4", "mistral-small-2603", "mistral-small-2603",
    0.15, 0.6, 262_144, 16_384),
  mistralModel("codestral-25.08", "Codestral 25.08", "codestral-2508", "codestral-2508",
    0.3, 0.9, 256_000, 16_384),
  mistralModel("ministral-3-14b", "Ministral 3 14B", "ministral-14b-2512", "ministral-3-14b-2512",
    0.2, 0.2, 262_144, 16_384),
  mistralModel("ministral-3-8b", "Ministral 3 8B", "ministral-8b-2512", "ministral-3-8b-2512",
    0.15, 0.15, 262_144, 16_384),
  mistralModel("ministral-3-3b", "Ministral 3 3B", "ministral-3b-2512", "ministral-3-3b-2512",
    0.1, 0.1, 131_072, 16_384),
  gptSolPreset(
    "gpt-6.2-sol-medium",
    "GPT-6.2 Sol Medium",
    "openai/gpt-6.2-sol",
    "medium",
  ),
  gptSolPreset(
    "gpt-6.2-sol-high",
    "GPT-6.2 Sol High",
    "openai/gpt-6.2-sol",
    "high",
  ),
  gptSolPreset(
    "gpt-6.2-sol-max",
    "GPT-6.2 Sol Max",
    "openai/gpt-6.2-sol",
    "max",
  ),
  // `ultra` is our stable product alias, not a provider reasoning effort:
  // OpenRouter's Sol Pro route supplies pro mode and we enforce max effort.
  gptSolPreset(
    "gpt-6.2-sol-ultra",
    "GPT-6.2 Sol Ultra",
    "openai/gpt-6.2-sol-pro",
    "max",
    1_504,
  ),
];

/**
 * Build an immutable catalog view. Throws on duplicates or a missing /
 * disabled baseline so a bad catalog fails at startup, not per request.
 */
export function buildCatalog(
  entries: readonly CatalogEntry[],
  baselineAlias: string,
  version: string,
  releasedAtMs: number,
): ModelCatalog {
  const byAliasMap = new Map<string, CatalogEntry>();
  for (const entry of entries) {
    if (byAliasMap.has(entry.alias)) throw new Error(`duplicate catalog alias: ${entry.alias}`);
    byAliasMap.set(entry.alias, entry);
  }
  const baseline = byAliasMap.get(baselineAlias);
  if (baseline === undefined || baseline.status !== "enabled") {
    throw new Error(`catalog baseline missing or disabled: ${baselineAlias}`);
  }
  return {
    version,
    releasedAtMs,
    baselineAlias,
    entries,
    byAlias: (alias: string) => byAliasMap.get(alias),
    enabledEntries: () => entries.filter((e) => e.status === "enabled"),
  };
}

/** The compiled Stage 1 catalog. */
export const staticCatalog: ModelCatalog = buildCatalog(
  STAGE1_ENTRIES,
  BASELINE_ALIAS,
  STATIC_CATALOG_VERSION,
  STATIC_CATALOG_RELEASED_AT_MS,
);

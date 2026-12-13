import type { AppEnv } from "../config";
import { staticCatalog } from "./catalog";

export const CATALOG_STATUS_KV_KEY = "catalog:openrouter:status:v1";
const CATALOG_STATUS_TTL_SECONDS = 172_800;
const MAX_CATALOG_BYTES = 2_000_000;

export interface CatalogStatusEntry {
  alias: string;
  upstreamModel: string;
  available: boolean;
  inputUsdPerMtok: number | null;
  outputUsdPerMtok: number | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  tools: boolean | null;
  structuredOutputs: boolean | null;
  pricingChanged: boolean;
  limitsReduced: boolean;
}

export interface CatalogStatus {
  source: "openrouter";
  routingSource: "compiled_allowlist";
  fetchedAt: number;
  catalogVersion: string;
  entries: CatalogStatusEntry[];
}

interface RemoteModel {
  id?: unknown;
  context_length?: unknown;
  pricing?: unknown;
  supported_parameters?: unknown;
  top_provider?: unknown;
}

function finitePositive(value: unknown): number | null {
  const number = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(number) && number >= 0 ? number : null;
}

async function boundedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_CATALOG_BYTES) throw new Error("catalog_too_large");
  if (response.body === null) return "";
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > MAX_CATALOG_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("catalog_too_large");
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function syncCatalogStatus(
  env: AppEnv,
  fetcher: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<CatalogStatus> {
  if (env.OPENROUTER_API_KEY === undefined || env.OPENROUTER_API_KEY === "") {
    throw new Error("catalog_credential_missing");
  }
  const response = await fetcher("https://openrouter.ai/api/v1/models", {
    headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`catalog_upstream_${response.status}`);
  }
  const parsed = JSON.parse(await boundedText(response)) as { data?: unknown };
  if (!Array.isArray(parsed.data)) throw new Error("catalog_invalid_shape");
  const remote = new Map<string, RemoteModel>();
  for (const item of parsed.data) {
    if (typeof item !== "object" || item === null) continue;
    const model = item as RemoteModel;
    if (typeof model.id === "string") remote.set(model.id, model);
  }

  const entries = staticCatalog.entries.map((entry): CatalogStatusEntry => {
    const model = remote.get(entry.provider.upstreamModel);
    if (model === undefined) {
      return {
        alias: entry.alias,
        upstreamModel: entry.provider.upstreamModel,
        available: false,
        inputUsdPerMtok: null,
        outputUsdPerMtok: null,
        contextWindow: null,
        maxOutputTokens: null,
        tools: null,
        structuredOutputs: null,
        pricingChanged: false,
        limitsReduced: false,
      };
    }
    const pricing = typeof model.pricing === "object" && model.pricing !== null
      ? model.pricing as Record<string, unknown>
      : {};
    const topProvider = typeof model.top_provider === "object" && model.top_provider !== null
      ? model.top_provider as Record<string, unknown>
      : {};
    const supported = new Set(Array.isArray(model.supported_parameters)
      ? model.supported_parameters.filter((value): value is string => typeof value === "string")
      : []);
    const inputPerToken = finitePositive(pricing.prompt);
    const outputPerToken = finitePositive(pricing.completion);
    const inputUsdPerMtok = inputPerToken === null ? null : inputPerToken * 1_000_000;
    const outputUsdPerMtok = outputPerToken === null ? null : outputPerToken * 1_000_000;
    const contextWindow = finitePositive(model.context_length);
    const maxOutputTokens = finitePositive(topProvider.max_completion_tokens);
    return {
      alias: entry.alias,
      upstreamModel: entry.provider.upstreamModel,
      available: true,
      inputUsdPerMtok,
      outputUsdPerMtok,
      contextWindow,
      maxOutputTokens,
      tools: supported.has("tools"),
      structuredOutputs: supported.has("structured_outputs") || supported.has("response_format"),
      pricingChanged:
        (inputUsdPerMtok !== null && inputUsdPerMtok !== entry.cost.inputUsdPerMtok) ||
        (outputUsdPerMtok !== null && outputUsdPerMtok !== entry.cost.outputUsdPerMtok),
      limitsReduced:
        (contextWindow !== null && contextWindow < entry.capabilities.contextWindow) ||
        (maxOutputTokens !== null && maxOutputTokens < entry.capabilities.maxOutputTokens),
    };
  });
  const snapshot: CatalogStatus = {
    source: "openrouter",
    routingSource: "compiled_allowlist",
    fetchedAt: nowMs,
    catalogVersion: staticCatalog.version,
    entries,
  };
  await env.CACHE.put(CATALOG_STATUS_KV_KEY, JSON.stringify(snapshot), {
    expirationTtl: CATALOG_STATUS_TTL_SECONDS,
  });
  return snapshot;
}

export async function readCatalogStatus(env: AppEnv): Promise<CatalogStatus | null> {
  const raw = await env.CACHE.get(CATALOG_STATUS_KV_KEY);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as CatalogStatus;
    return parsed.source === "openrouter" && Array.isArray(parsed.entries) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Provider lane selection (ADR-0028/0030).
 *
 * A lane is the credential + endpoint surface a catalog alias can
 * serve on: the Stage-1 OpenRouter fail-safe lane, or a vendor's
 * direct lane when (a) the operator configured that provider's Worker
 * secret, (b) the alias declares a native model id for it, and (c)
 * the request's features are fully supported by the lane.
 *
 * Selection is deterministic per (catalog entry, env presence, request
 * features): identical inputs always pick the same lane, so a retried
 * or affinity-reused route behaves identically. The direct lanes never
 * widen model permissions — an alias reachable on a direct lane was
 * already allowlisted by policy.
 */
import type { CatalogEntry } from "../catalog/catalog";
import type { AppEnv } from "../config";
import type { ProviderAdapter } from "./types";
import type { ProfileLane } from "../routing/profiles";
import { providerAdapter as openRouterAdapter } from "./openrouter";
import { OpenAIViaAIGateway } from "./openai-direct";
import { AnthropicViaAIGateway } from "./anthropic-direct";
import { ZaiCodingPlanAdapter } from "./zai-direct";
import { MistralViaAIGateway } from "./mistral-direct";

export type ProviderLane = "openrouter" | "openai" | "anthropic" | "zai" | "mistral";

export interface LaneSelectionInput {
  readonly entry: CatalogEntry;
  /** Validated env presence flags (never values). */
  readonly openaiKeyPresent: boolean;
  readonly anthropicKeyPresent: boolean;
  readonly zaiKeyPresent: boolean;
  /** Mistral platform lane credential presence (ADR-0039). */
  readonly mistralKeyPresent: boolean;
  /** `ROUTER_DIRECT_LANES !== "off"` — the operator kill switch. */
  readonly directLanesEnabled: boolean;
  /** Structured-output requests stay on the OpenRouter fail-safe lane. */
  readonly structuredOutput: boolean;
  /**
   * Any tool declares OpenAI `strict: true`. The Anthropic Messages API
   * has no strict-schema surface, so serving such a request there would
   * silently drop the caller's argument constraint; strict-tool requests
   * keep the OpenAI-compatible lanes, where the flag forwards verbatim.
   * Optional: absent means no strict tools.
   */
  readonly strictTools?: boolean;
  /**
   * The request carries a tool surface (`tools`, `tool_choice`, tool
   * messages). Retained for telemetry / future lane capability gates.
   * ADR-0043: OpenAI direct is preferred even with tools; a vendor 400
   * is rescued by the OpenRouter twin splice (ADR-0041 §2).
   */
  readonly toolSurface?: boolean;
  /**
   * Operator privacy posture (ZDR / data-collection denial). Direct
   * lanes honor it like they honor every other hard constraint.
   */
  readonly privacyRestricted: boolean;
  /**
   * Ordered direct-lane preference from the active routing profile
   * (ADR-0031). Empty/absent = legacy precedence (anthropic → zai →
   * openai → openrouter). OpenRouter is the implicit tail either way.
   */
  readonly providerPool?: readonly ProfileLane[];
}

function laneSupported(
  lane: ProfileLane,
  entry: CatalogEntry,
  input: LaneSelectionInput,
): boolean {
  const lanes = entry.provider.lanes;
  switch (lane) {
    case "anthropic":
      // The Anthropic lane has no structured-output surface yet; such
      // requests keep the OpenAI contract guarantee (ADR-0028). The
      // same applies to strict-tool requests: Messages has no strict
      // schema surface, and dropping the flag would silently weaken
      // the caller's constraint.
      return (
        !input.structuredOutput &&
        input.strictTools !== true &&
        input.anthropicKeyPresent &&
        lanes?.anthropic !== undefined
      );
    case "zai":
      return !input.structuredOutput && input.zaiKeyPresent && lanes?.zai !== undefined;
    case "mistral":
      // Mistral's chat surface accepts OpenAI-style json_schema
      // response_format (ADR-0039), so structured output is allowed.
      return input.mistralKeyPresent && lanes?.mistral !== undefined;
    case "openai":
      // Prefer the direct OpenAI lane whenever the key + native id exist
      // (ADR-0043). Tool-surface requests may still 400 on the vendor
      // chat/completions surface; chat.ts then splices the OpenRouter
      // twin for the same alias (ADR-0041 fail-safe rescue).
      return input.openaiKeyPresent && lanes?.openai !== undefined;
    default:
      return false; // openrouter: handled as the implicit tail
  }
}

/**
 * Pick the lane for one candidate attempt. A routing profile's provider
 * pool is walked in ITS order (ADR-0031); without a profile the legacy
 * precedence applies. OpenRouter remains the fail-safe tail in both
 * cases: every unsupported combination degrades to it.
 */
export function selectProviderLane(input: LaneSelectionInput): ProviderLane {
  const { entry, directLanesEnabled, privacyRestricted, providerPool } = input;
  if (!directLanesEnabled || privacyRestricted) return "openrouter";
  if (providerPool !== undefined && providerPool.length > 0) {
    for (const lane of providerPool) {
      if (lane === "openrouter") return "openrouter";
      if (laneSupported(lane, entry, input)) return lane;
    }
    return "openrouter";
  }
  if (laneSupported("anthropic", entry, input)) return "anthropic";
  if (laneSupported("zai", entry, input)) return "zai";
  if (laneSupported("openai", entry, input)) return "openai";
  // Mistral trails every other direct lane: its included monthly API
  // credits (ADR-0039) are the scarcest budget, so it serves when the
  // pricier lanes are absent or as late fallback before OpenRouter.
  if (laneSupported("mistral", entry, input)) return "mistral";
  return "openrouter";
}

/** Lane-specific upstream model id; undefined means the lane is unavailable. */
export function laneUpstreamModel(
  provider: CatalogEntry["provider"],
  lane: ProviderLane,
): string | undefined {
  if (lane === "openrouter") return provider.upstreamModel;
  if (lane === "openai") return provider.lanes?.openai;
  if (lane === "anthropic") return provider.lanes?.anthropic;
  if (lane === "mistral") return provider.lanes?.mistral;
  return provider.lanes?.zai;
}

/**
 * Resolve the adapter for a lane. The `UPSTREAM` test seam overrides
 * every lane so existing fake-provider tests exercise one code path.
 */
export function providerAdapterForLane(env: AppEnv, lane: ProviderLane): ProviderAdapter {
  if (env.UPSTREAM !== undefined) return env.UPSTREAM;
  if (lane === "openai") return new OpenAIViaAIGateway(env);
  if (lane === "anthropic") return new AnthropicViaAIGateway(env);
  if (lane === "zai") return new ZaiCodingPlanAdapter(env);
  if (lane === "mistral") return new MistralViaAIGateway(env);
  return openRouterAdapter(env);
}

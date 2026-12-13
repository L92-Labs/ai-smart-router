/**
 * Typed view of the Worker's runtime bindings.
 *
 * The binding surface (`CACHE`, `DATA`, `DB`, `ANALYTICS`, router vars)
 * comes from the Wrangler-generated `worker-configuration.d.ts`
 * (`interface Env`, regenerated via `wrangler types`; CI verifies it is
 * up to date with `wrangler types --check`), so config drift between
 * wrangler.jsonc and code is a type error instead of a runtime
 * surprise. This module adds only what Wrangler cannot generate:
 *
 * - the runtime provider secret name (`OPENROUTER_API_KEY`), declared
 *   optional and never logged or echoed — `env.ts` records only its presence;
 * - the `UPSTREAM` test seam (injected fake provider adapter), which
 *   never appears in wrangler.jsonc or any deployed environment.
 */
import type { ProviderAdapter } from "./providers/types";
import type { AuthSuccess } from "./auth/service";

/** Runtime secret names (declared here; values live in Wrangler secrets). */
export interface AppEnvSecrets {
  /** OpenRouter token (Worker secret; presence-only validation). */
  readonly OPENROUTER_API_KEY?: string;
  /**
   * Direct OpenAI lane credential (ADR-0028; presence-only validation).
   * When present, OpenAI-family aliases may serve on the `openai` lane
   * through AI Gateway; OpenRouter remains the fail-safe route.
   */
  readonly OPENAI_API_KEY?: string;
  /**
   * Direct Anthropic lane credential (ADR-0028; presence-only
   * validation). Injected as `x-api-key` on the gateway's Anthropic
   * mount; Anthropic Messages translation stays inside the adapter.
   */
  readonly ANTHROPIC_API_KEY?: string;
  /**
   * Z.AI GLM Coding Plan credential (ADR-0030; presence-only
   * validation). Plan keys serve ONLY the OpenAI-compatible coding
   * endpoint, so this lane fetches the provider directly; PRD §6/§12
   * were amended to permit owner-owned plan traffic in the router.
   */
  readonly ZAI_CODING_PLAN_API_KEY?: string;
  /**
   * Mistral platform lane credential (ADR-0039; presence-only
   * validation). Injected as a bearer token on the gateway's Mistral
   * mount (OpenAI-compatible surface). Included monthly API credits
   * apply; with pay-as-you-go off, the lane hard-stops when the
   * allowance empties, and the router falls back to OpenRouter.
   */
  readonly MISTRAL_API_KEY?: string;
  /**
   * Stage-2 key-derivation secret (Worker secret; presence-only
   * validation). Backs KV affinity keys and AI Gateway custom cache
   * keys (ADR-0008 D6/D7). Provision with
   * `wrangler secret put ROUTER_DERIVATION_KEY`; when absent, affinity
   * is disabled and custom cache keys are omitted (safe degradation).
   */
  readonly ROUTER_DERIVATION_KEY?: string;
  /** Stage-3 AES-GCM content-capture key; optional and presence-gated. */
  readonly SHADOW_CONTENT_KEY?: string;
}

/** Test-only seam: injected upstream adapter (tests / local fakes). */
export interface AppEnvSeam {
  readonly UPSTREAM?: ProviderAdapter;
  /** Set only by the named dashboard service entrypoint; never from public HTTP. */
  readonly ACCESS_AUTH?: AuthSuccess;
}

/**
 * Bindings supplied by Wrangler at runtime, generated from
 * wrangler.jsonc (`worker-configuration.d.ts`) plus the minimal
 * explicit extensions above. `ANALYTICS` is re-widened to optional: the
 * dataset binding is provisioned per environment but the app must keep
 * working (metadata-only logging) when it is absent.
 */
type RequiredBindingName = "AI" | "CACHE" | "DATA" | "DB" | "SHADOW_QUEUE";
type RuntimeVarName =
  | "CORS_ORIGINS"
  | "CF_GATEWAY_ID"
  | "ROUTER_KILL_SWITCH"
  | "ROUTER_LIVE_LEARNING"
  | "ROUTER_DIRECT_LANES"
  | "ROUTER_UPSTREAM_TOTAL_TIMEOUT_MS"
  | "ROUTER_UPSTREAM_FIRST_BYTE_TIMEOUT_MS"
  | "ROUTER_UPSTREAM_IDLE_TIMEOUT_MS"
  | "ROUTER_MAX_BODY_BYTES";

/**
 * Every deployed environment declares these generated bindings/vars. The
 * base Wrangler environment is optional only because bindings live under
 * named `dev`/`prod` environments; this mapped view narrows that generated
 * union without duplicating platform binding types by hand.
 */
type DeployedEnv = Omit<Env, "ANALYTICS" | "ROUTER_JEV_MODE" | "ROUTER_JEV_PROJECTS" | "ROUTER_DECISION_MODEL" | "ROUTER_DECISION_PROJECTS" | RequiredBindingName | RuntimeVarName> &
  Required<Pick<Env, RequiredBindingName>> &
  { [K in RuntimeVarName]: string };

export type AppEnv = DeployedEnv & {
  readonly ANALYTICS?: AnalyticsEngineDataset;
  /** Operator opt-in: bounded TypeSafe evaluation sends user text to Jev. */
  readonly ROUTER_JEV_MODE?: string;
  readonly ROUTER_JEV_PROJECTS?: string;
  /**
   * Direct provider lane kill switch (ADR-0028). `off` forces every
   * alias onto the OpenRouter fail-safe lane regardless of configured
   * provider secrets; any other value (including absent) selects lanes
   * automatically. Declared like ROUTER_JEV_MODE: optional extension,
   * values never logged.
   */
  readonly ROUTER_DIRECT_LANES?: string;
  /**
   * Decision-model routing gate (ADR-0029). `on` allows gated projects
   * to classify unannotated auto traffic with the router's own cheap
   * lane; off (default) means zero decision calls.
   */
  readonly ROUTER_DECISION_MODEL?: string;
  /** Comma-separated project ids opted in to the decision model. */
  readonly ROUTER_DECISION_PROJECTS?: string;
} & AppEnvSecrets &
  AppEnvSeam;

/**
 * Derived, validated runtime configuration. Constructed once per request
 * via {@link loadConfig} from {@link AppEnv}.
 */
export interface Config {
  /** Set of origins permitted to make credentialess browser requests. */
  readonly corsOrigins: ReadonlySet<string>;
}

/** Parse a comma-separated env var into a deduplicated set of values. */
function parseList(raw: string): ReadonlySet<string> {
  const out = new Set<string>();
  for (const piece of (raw ?? "").split(",")) {
    const value = piece.trim();
    if (value) out.add(value);
  }
  return out;
}

/**
 * Build an immutable {@link Config} view from raw bindings. Pure: no I/O,
 * no throwing — safe to call on every request.
 */
export function loadConfig(env: AppEnv): Config {
  return {
    corsOrigins: parseList(env.CORS_ORIGINS),
  };
}

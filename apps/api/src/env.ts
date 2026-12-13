/**
 * Router environment validation without secret values (TRD §17 Stage 1).
 *
 * Validates the shape of every non-secret `vars` entry and records only
 * the *presence* of secrets. Error reports carry field names, never
 * values, so a misconfigured deployment cannot leak configuration into
 * logs or responses.
 */
import type { AppEnv } from "./config";

/** Validated, non-secret router configuration. */
export interface RouterEnvConfig {
  readonly gatewayId: string;
  readonly killSwitch: boolean;
  /** Global adaptive-learning permission. Project config can still disable it. */
  readonly liveLearningEnabled: boolean;
  /** `false` when `ROUTER_DIRECT_LANES=off` forces the OpenRouter lane. */
  readonly directLanesEnabled: boolean;
  readonly totalTimeoutMs: number;
  readonly firstByteTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly maxBodyBytes: number;
  /** Presence only — never the value. */
  readonly openrouterKeyPresent: boolean;
  /** Direct OpenAI lane credential presence (ADR-0028). */
  readonly openaiKeyPresent: boolean;
  /** Direct Anthropic lane credential presence (ADR-0028). */
  readonly anthropicKeyPresent: boolean;
  /** Z.AI GLM Coding Plan lane credential presence (ADR-0030). */
  readonly zaiKeyPresent: boolean;
  /** Mistral platform lane credential presence (ADR-0039). */
  readonly mistralKeyPresent: boolean;
  /** Stage-2 derivation secret presence (affinity / cache keys). */
  readonly derivationKeyPresent: boolean;
}

export type RouterEnvValidation =
  | { ok: true; config: RouterEnvConfig }
  | { ok: false; fields: string[] };

export const GATEWAY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Whole decimal strings only. `parseInt` would accept prefixes like
 * "5000abc" or "0x10" and silently drop the garbage; env vars holding
 * anything but [0-9]+ are configuration errors and fail closed.
 */
const DECIMAL_RE = /^[0-9]+$/;

function intInRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw === "") return fallback;
  if (!DECIMAL_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

/**
 * Validate router vars. Pure; safe to call on every request. Returns the
 * offending field names on failure — values are deliberately dropped.
 */
export function validateRouterEnv(env: AppEnv): RouterEnvValidation {
  const fields: string[] = [];
  if (env.ROUTER_JEV_MODE !== undefined && !["off", "escalate"].includes(env.ROUTER_JEV_MODE)) {
    fields.push("ROUTER_JEV_MODE");
  }

  const gatewayId = (env.CF_GATEWAY_ID ?? "").trim();
  if (!GATEWAY_ID_RE.test(gatewayId)) fields.push("CF_GATEWAY_ID");

  const killSwitchRaw = (env.ROUTER_KILL_SWITCH ?? "off").trim().toLowerCase();
  if (killSwitchRaw !== "on" && killSwitchRaw !== "off") fields.push("ROUTER_KILL_SWITCH");
  const liveLearningRaw = (env.ROUTER_LIVE_LEARNING ?? "off").trim().toLowerCase();
  if (liveLearningRaw !== "on" && liveLearningRaw !== "off") fields.push("ROUTER_LIVE_LEARNING");
  const directLanesRaw = (env.ROUTER_DIRECT_LANES ?? "auto").trim().toLowerCase();
  if (directLanesRaw !== "auto" && directLanesRaw !== "off") fields.push("ROUTER_DIRECT_LANES");

  const totalTimeoutMs = intInRange(env.ROUTER_UPSTREAM_TOTAL_TIMEOUT_MS, 120_000, 1_000, 600_000);
  if (totalTimeoutMs === null) fields.push("ROUTER_UPSTREAM_TOTAL_TIMEOUT_MS");
  const firstByteTimeoutMs = intInRange(
    env.ROUTER_UPSTREAM_FIRST_BYTE_TIMEOUT_MS,
    20_000,
    100,
    300_000,
  );
  if (firstByteTimeoutMs === null) fields.push("ROUTER_UPSTREAM_FIRST_BYTE_TIMEOUT_MS");
  const idleTimeoutMs = intInRange(env.ROUTER_UPSTREAM_IDLE_TIMEOUT_MS, 30_000, 100, 300_000);
  if (idleTimeoutMs === null) fields.push("ROUTER_UPSTREAM_IDLE_TIMEOUT_MS");
  const maxBodyBytes = intInRange(env.ROUTER_MAX_BODY_BYTES, 2_097_152, 1_024, 10_485_760);
  if (maxBodyBytes === null) fields.push("ROUTER_MAX_BODY_BYTES");

  if (fields.length > 0) return { ok: false, fields };

  return {
    ok: true,
    config: {
      gatewayId,
      killSwitch: killSwitchRaw === "on",
      liveLearningEnabled: liveLearningRaw === "on",
      directLanesEnabled: directLanesRaw === "auto",
      totalTimeoutMs: totalTimeoutMs as number,
      firstByteTimeoutMs: firstByteTimeoutMs as number,
      idleTimeoutMs: idleTimeoutMs as number,
      maxBodyBytes: maxBodyBytes as number,
      openrouterKeyPresent: typeof env.OPENROUTER_API_KEY === "string" && env.OPENROUTER_API_KEY.length > 0,
      openaiKeyPresent: typeof env.OPENAI_API_KEY === "string" && env.OPENAI_API_KEY.length > 0,
      anthropicKeyPresent:
        typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.length > 0,
      zaiKeyPresent:
        typeof env.ZAI_CODING_PLAN_API_KEY === "string" && env.ZAI_CODING_PLAN_API_KEY.length > 0,
      mistralKeyPresent:
        typeof env.MISTRAL_API_KEY === "string" && env.MISTRAL_API_KEY.length > 0,
      derivationKeyPresent:
        typeof env.ROUTER_DERIVATION_KEY === "string" && env.ROUTER_DERIVATION_KEY.length > 0,
    },
  };
}

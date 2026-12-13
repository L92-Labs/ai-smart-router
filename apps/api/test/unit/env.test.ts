import { describe, expect, it } from "vitest";
import { validateRouterEnv } from "../../src/env";
import { makeEnv } from "../helpers";

describe("router env validation", () => {
  it("accepts valid vars and reports secret presence as booleans", () => {
    const { env } = makeEnv();
    const result = validateRouterEnv(env);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.gatewayId).toBe("test-gateway");
      expect(result.config.killSwitch).toBe(false);
      expect(result.config.liveLearningEnabled).toBe(true);
      expect(result.config.openrouterKeyPresent).toBe(true);
      expect(result.config.derivationKeyPresent).toBe(true);
    }
    // Presence flips to false when the Stage-2 derivation secret is
    // absent — affinity/cache keys degrade safely (ADR-0008 D6/D7).
    const without = makeEnv({ ROUTER_DERIVATION_KEY: "" });
    const result2 = validateRouterEnv(without.env);
    expect(result2.ok).toBe(true);
    if (result2.ok) expect(result2.config.derivationKeyPresent).toBe(false);
  });

  it("rejects malformed gateway ids by field name only", () => {
    const badGateway = makeEnv({ CF_GATEWAY_ID: "bad gateway id!" });
    const result = validateRouterEnv(badGateway.env);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fields).toContain("CF_GATEWAY_ID");
  });

  it("rejects invalid kill switch and timeout values", () => {
    const kill = makeEnv({ ROUTER_KILL_SWITCH: "maybe" });
    expect(validateRouterEnv(kill.env).ok).toBe(false);

    const learning = makeEnv({ ROUTER_LIVE_LEARNING: "maybe" });
    const learningResult = validateRouterEnv(learning.env);
    expect(learningResult.ok).toBe(false);
    if (!learningResult.ok) expect(learningResult.fields).toContain("ROUTER_LIVE_LEARNING");

    const timeout = makeEnv({ ROUTER_UPSTREAM_TOTAL_TIMEOUT_MS: "10" });
    const result = validateRouterEnv(timeout.env);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fields).toContain("ROUTER_UPSTREAM_TOTAL_TIMEOUT_MS");

    const body = makeEnv({ ROUTER_MAX_BODY_BYTES: "abc" });
    expect(validateRouterEnv(body.env).ok).toBe(false);
  });

  it("parses integers as whole decimal strings only (no parseInt prefixes)", () => {
    // "5000abc", "1e3", "0x10", and " 500" must all be rejected instead
    // of silently parsing the numeric prefix.
    for (const bad of ["5000abc", "1e3", "0x10", " 500", "500 ", "+500", "٥٠٠"]) {
      const env = makeEnv({ ROUTER_UPSTREAM_IDLE_TIMEOUT_MS: bad });
      const result = validateRouterEnv(env.env);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.fields).toContain("ROUTER_UPSTREAM_IDLE_TIMEOUT_MS");
    }

    const good = makeEnv({ ROUTER_UPSTREAM_IDLE_TIMEOUT_MS: "750" });
    const result = validateRouterEnv(good.env);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.idleTimeoutMs).toBe(750);
  });

  it("never carries secret values in the validated config", () => {
    const { env } = makeEnv();
    const result = validateRouterEnv(env);
    expect(result.ok).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("test-only-openrouter-key");
  });
});

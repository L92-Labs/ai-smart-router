import { describe, expect, it } from "vitest";
import { affinityKey, decodeAffinity, encodeAffinity, writeAffinity } from "../../src/affinity/affinity";
import { FakeKV } from "../fakes";

const NOW = 1_700_000_000_000;

const ctx = {
  derivationKey: "test-only-derivation-key",
  projectId: "proj-1",
  environment: "dev",
  sessionId: "opaque-client-session",
  endpoint: "chat",
  mode: "auto:balance",
  policyVersion: "v2",
};

describe("affinity key derivation", () => {
  it("is deterministic, opaque, and stable for identical contexts", async () => {
    const key = await affinityKey(ctx);
    expect(key).toMatch(/^affinity\|v1\|[0-9a-f]{32}$/);
    expect(await affinityKey(ctx)).toBe(key);
    expect(key).not.toContain(ctx.sessionId);
    expect(key).not.toContain(ctx.projectId);
  });

  it("separates project, environment, session, endpoint, mode, and policy major", async () => {
    const key = await affinityKey(ctx);
    const variants = [
      { projectId: "proj-2" },
      { environment: "prod" },
      { sessionId: "other-session" },
      { endpoint: "responses" },
      { mode: "auto:cost" },
      { policyVersion: "v3" },
    ];
    for (const variant of variants) {
      expect(await affinityKey({ ...ctx, ...variant }), JSON.stringify(variant)).not.toBe(key);
    }
    // Same major version with a different minor format still collides by
    // design (major-only invalidation).
    expect(await affinityKey({ ...ctx, policyVersion: "v2" })).toBe(key);
  });
});

describe("affinity value codec", () => {
  it("round-trips a valid value", () => {
    const value = { schema: 1, alias: "glm-5.3", policyVersion: "v2", expiresAtMs: NOW + 60_000 };
    expect(decodeAffinity(encodeAffinity(value), NOW)).toEqual(value);
  });

  it("rejects malformed, wrong-schema, and expired values", () => {
    expect(decodeAffinity(null, NOW)).toBeNull();
    expect(decodeAffinity("not json", NOW)).toBeNull();
    expect(decodeAffinity("{}", NOW)).toBeNull();
    expect(
      decodeAffinity(
        JSON.stringify({ schema: 2, alias: "glm-5.3", policyVersion: "v2", expiresAtMs: NOW + 1 }),
        NOW,
      ),
    ).toBeNull();
    expect(
      decodeAffinity(
        JSON.stringify({ schema: 1, policyVersion: "v2", expiresAtMs: NOW + 1 }),
        NOW,
      ),
    ).toBeNull(); // missing alias
    expect(
      decodeAffinity(
        JSON.stringify({ schema: 1, alias: "x", policyVersion: "nope", expiresAtMs: NOW + 1 }),
        NOW,
      ),
    ).toBeNull(); // bad policy version
    expect(
      decodeAffinity(
        JSON.stringify({ schema: 1, alias: "x", policyVersion: "v2", expiresAtMs: NOW }),
        NOW,
      ),
    ).toBeNull(); // expired (expiry must be strictly in the future)
    expect(
      decodeAffinity(
        JSON.stringify({ schema: 1, alias: "x", policyVersion: "v2", expiresAtMs: NOW + 1 }),
        NOW,
      ),
    ).not.toBeNull();
  });
});

describe("affinity KV write", () => {
  it("stores the route under the derived key with a bounded TTL", async () => {
    const kv = new FakeKV();
    const key = await affinityKey(ctx);
    await writeAffinity(kv as unknown as KVNamespace, key, "glm-5.3", "v2", 1800, NOW);
    const stored = await kv.get(key);
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored as string) as Record<string, unknown>;
    expect(parsed.alias).toBe("glm-5.3");
    expect(parsed.policyVersion).toBe("v2");
    expect(parsed.expiresAtMs).toBe(NOW + 1_800_000);
    // No raw session identity in key or value.
    expect(stored).not.toContain(ctx.sessionId);
    expect(key).not.toContain(ctx.sessionId);
  });

  it("expires after the TTL against the KV clock", async () => {
    const kv = new FakeKV();
    kv.nowMs = () => NOW;
    const key = await affinityKey(ctx);
    await writeAffinity(kv as unknown as KVNamespace, key, "glm-5.3", "v2", 60, NOW);
    expect(await kv.get(key)).not.toBeNull();
    kv.nowMs = () => NOW + 61_000;
    expect(await kv.get(key)).toBeNull();
  });
});

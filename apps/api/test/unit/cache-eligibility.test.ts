import { describe, expect, it } from "vitest";
import { decideCacheEligibility, deriveCacheKey } from "../../src/cache/eligibility";
import { DEFAULT_POLICY, type PolicyDocument } from "../../src/routing/policy";
import type { RequestFeatures } from "../../src/routing/features";

function features(overrides: Partial<RequestFeatures> = {}): RequestFeatures {
  return {
    endpoint: "chat",
    modality: "text",
    tools: false,
    structuredOutput: false,
    approxContextTokens: 100,
    approxOutputTokens: 1024,
    sessionDepth: 1,
    taskClass: "general-generation",
    riskClass: "low",
    personalized: false,
    deterministic: true,
    deadlineMs: 120_000,
    deadlineExplicit: false,
    complexityScore: 0.3,
    streaming: false,
    ...overrides,
    taskSubtype: overrides.taskSubtype ?? "general-generation",
    classifierSource: overrides.classifierSource ?? "local",
    classifierConfidence: overrides.classifierConfidence ?? 0.8,
    qualityFloor: overrides.qualityFloor ?? null,
    maxCostMicrousd: overrides.maxCostMicrousd ?? null,
  };
}

function policyWithAllow(
  allow: Partial<PolicyDocument["cache"]["allow"]>,
): PolicyDocument {
  const policy = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as PolicyDocument;
  policy.cache.allow = { ...policy.cache.allow, ...allow };
  return policy;
}

describe("cache eligibility defaults", () => {
  it("marks a clean, deterministic, known-task, non-streaming request eligible", () => {
    const decision = decideCacheEligibility({ features: features(), policy: DEFAULT_POLICY, callerCache: undefined });
    expect(decision.status).toBe("eligible");
    expect(decision.control.mode).toBe("cache");
    if (decision.control.mode === "cache") {
      expect(decision.control.ttlSeconds).toBe(DEFAULT_POLICY.cache.ttlSeconds);
      expect(decision.control.cacheKey).toBeUndefined();
    }
  });

  it("skips every risky category by default (property matrix)", () => {
    const risky: Array<Partial<RequestFeatures>> = [
      { personalized: true },
      { tools: true },
      { riskClass: "high" },
      { taskClass: "unknown" },
      { deterministic: false },
      { streaming: true },
    ];
    for (const override of risky) {
      const decision = decideCacheEligibility({
        features: features(override),
        policy: DEFAULT_POLICY,
        callerCache: undefined,
      });
      expect(decision.status, JSON.stringify(override)).toBe("skip");
      expect(decision.control.mode).toBe("skip");
    }
  });

  it("treats medium risk as cacheable (only high risk skips)", () => {
    const decision = decideCacheEligibility({
      features: features({ riskClass: "medium" }),
      policy: DEFAULT_POLICY,
      callerCache: undefined,
    });
    expect(decision.status).toBe("eligible");
  });

  it("honors caller cache:skip as a hard tighten (never relaxes)", () => {
    const decision = decideCacheEligibility({
      features: features(),
      policy: DEFAULT_POLICY,
      callerCache: "skip",
    });
    expect(decision.status).toBe("skip");
    // "auto" is the neutral default.
    const auto = decideCacheEligibility({
      features: features(),
      policy: DEFAULT_POLICY,
      callerCache: "auto",
    });
    expect(auto.status).toBe("eligible");
  });

  it("reports disabled when the policy turns response caching off", () => {
    const policy = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as PolicyDocument;
    policy.cache.enabled = false;
    const decision = decideCacheEligibility({ features: features(), policy, callerCache: undefined });
    expect(decision.status).toBe("disabled");
    expect(decision.control.mode).toBe("skip");
  });

  it("lets an accepted policy relax a category, one category at a time", () => {
    const matrix: Array<[Partial<RequestFeatures>, Partial<PolicyDocument["cache"]["allow"]>]> = [
      [{ personalized: true }, { personalized: true }],
      [{ tools: true }, { tools: true }],
      [{ riskClass: "high" }, { highRisk: true }],
      [{ taskClass: "unknown" }, { unknownTask: true }],
      [{ deterministic: false }, { nonDeterministic: true }],
      [{ streaming: true }, { streaming: true }],
    ];
    for (const [override, allow] of matrix) {
      const relaxed = decideCacheEligibility({
        features: features(override),
        policy: policyWithAllow(allow),
        callerCache: undefined,
      });
      expect(relaxed.status, JSON.stringify(override)).toBe("eligible");
      // Without the allowance the same request still skips.
      const strict = decideCacheEligibility({
        features: features(override),
        policy: DEFAULT_POLICY,
        callerCache: undefined,
      });
      expect(strict.status).toBe("skip");
    }
  });
});

describe("custom cache key derivation", () => {
  const base = {
    derivationKey: "test-only-derivation-key",
    projectId: "proj-1",
    environment: "dev",
    endpoint: "chat",
    routeAlias: "glm-5.3",
    canonicalRequest: '{"model":"z-ai/glm-5.3"}',
    policy: DEFAULT_POLICY,
  };

  it("is deterministic and hex-bounded", async () => {
    const key = await deriveCacheKey(base);
    expect(key).toMatch(/^[0-9a-f]{48}$/);
    expect(await deriveCacheKey(base)).toBe(key);
  });

  it("separates projects, environments, routes, requests, and policy versions", async () => {
    const key = await deriveCacheKey(base);
    const variants: Array<Partial<typeof base>> = [
      { projectId: "proj-2" },
      { environment: "prod" },
      { routeAlias: "glm-5.3-flash" },
      { canonicalRequest: '{"model":"z-ai/glm-5.3","temperature":0}' },
    ];
    for (const variant of variants) {
      expect(await deriveCacheKey({ ...base, ...variant }), JSON.stringify(variant)).not.toBe(key);
    }
    // Policy version and prompt version participate via the policy doc.
    const policyV4 = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as PolicyDocument;
    policyV4.version = "v6";
    expect(await deriveCacheKey({ ...base, policy: policyV4 })).not.toBe(key);
    const policyPrompt2 = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as PolicyDocument;
    policyPrompt2.promptVersion = "prompt-2";
    expect(await deriveCacheKey({ ...base, policy: policyPrompt2 })).not.toBe(key);
  });

  it("never embeds raw prompt content or identity in the key", async () => {
    const secretPrompt = await deriveCacheKey({
      ...base,
      canonicalRequest: '{"model":"m","messages":[{"role":"user","content":"TOP SECRET pineapple"}]}',
    });
    expect(secretPrompt).toMatch(/^[0-9a-f]{48}$/);
    expect(secretPrompt).not.toContain("SECRET");
  });
});

describe("TTL clamping", () => {
  it("clamps an out-of-range policy TTL into the documented gateway bounds", async () => {
    const policy = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as PolicyDocument;
    policy.cache.ttlSeconds = 5; // below the 60s gateway minimum
    const decision = decideCacheEligibility({ features: features(), policy, callerCache: undefined });
    if (decision.control.mode !== "cache") throw new Error("expected cache mode");
    expect(decision.control.ttlSeconds).toBe(60);
  });
});

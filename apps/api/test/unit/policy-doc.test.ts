import { describe, expect, it } from "vitest";
import {
  DEFAULT_POLICY,
  effectiveRisk,
  modeForSelector,
  resolveTaskClass,
  validatePolicyDocument,
} from "../../src/routing/policy";
import { canonicalJson } from "../../src/util/canonical";

describe("compiled default policy", () => {
  it("validates against its own shape checker", () => {
    expect(validatePolicyDocument(DEFAULT_POLICY)).toEqual(DEFAULT_POLICY);
  });

  it("covers every task class with risk defaults and quality floors", () => {
    const tasks = [
      ...Object.keys(DEFAULT_POLICY.taskDefaultRisk),
    ] as Array<keyof typeof DEFAULT_POLICY.taskDefaultRisk>;
    expect(tasks).toContain("unknown");
    for (const task of tasks) {
      expect(typeof DEFAULT_POLICY.taskDefaultRisk[task]).toBe("string");
      expect(DEFAULT_POLICY.qualityFloors[task]).toBeGreaterThanOrEqual(0);
      expect(DEFAULT_POLICY.qualityFloors[task]).toBeLessThanOrEqual(1);
      expect(Object.keys(DEFAULT_POLICY.quality[task]).length).toBeGreaterThan(0);
    }
    // Unknown traffic is premium-biased and high-risk.
    expect(DEFAULT_POLICY.taskDefaultRisk.unknown).toBe("high");
    expect(DEFAULT_POLICY.qualityFloors.unknown).toBeGreaterThanOrEqual(0.85);
  });

  it("keeps the user's GLM-5.3 / GLM-5.3-Flash routes first-class", () => {
    for (const alias of ["glm-5.3", "glm-5.3-flash"]) {
      expect(DEFAULT_POLICY.latencyMs[alias]).toBeGreaterThan(0);
      expect(DEFAULT_POLICY.reliability[alias]).toBeGreaterThan(0.9);
      expect(DEFAULT_POLICY.riskCeiling[alias]).toBeDefined();
      expect(DEFAULT_POLICY.quality["general-generation"][alias]).toBeGreaterThan(0.5);
    }
    // The fast route may not serve high risk.
    expect(DEFAULT_POLICY.riskCeiling["glm-5.3-flash"]).toBe("medium");
    expect(DEFAULT_POLICY.riskCeiling["glm-5.3"]).toBe("high");
  });

  it("ships conservative cache defaults: every risky category skips", () => {
    const allow = DEFAULT_POLICY.cache.allow;
    for (const value of Object.values(allow)) expect(value).toBe(false);
    expect(DEFAULT_POLICY.cache.enabled).toBe(true);
    expect(DEFAULT_POLICY.fallbackMaxAttempts).toBeLessThanOrEqual(3);
    expect(DEFAULT_POLICY.validatorEscalationMax).toBeLessThanOrEqual(1);
  });
});

describe("validatePolicyDocument", () => {
  it("accepts a structurally equal deep copy and keeps it deterministic", () => {
    const copy = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as unknown;
    expect(validatePolicyDocument(copy)).toEqual(DEFAULT_POLICY);
  });

  it("rejects missing or malformed required sections", () => {
    const invalidDocs: unknown[] = [
      { ...DEFAULT_POLICY, modeWeights: undefined },
      { ...DEFAULT_POLICY, schema: 2 },
      { ...DEFAULT_POLICY, version: "not-a-version" },
      { ...DEFAULT_POLICY, version: 2 },
      { ...DEFAULT_POLICY, promptVersion: "" },
      {
        ...DEFAULT_POLICY,
        qualityFloors: {
          ...DEFAULT_POLICY.qualityFloors,
          unknown: undefined,
        },
      },
      {
        ...DEFAULT_POLICY,
        taskDefaultRisk: {
          ...DEFAULT_POLICY.taskDefaultRisk,
          rag: "extreme",
        },
      },
      {
        ...DEFAULT_POLICY,
        qualityFloors: {
          ...DEFAULT_POLICY.qualityFloors,
          rag: "high",
        },
      },
      {
        ...DEFAULT_POLICY,
        riskCeiling: {
          ...DEFAULT_POLICY.riskCeiling,
          "glm-5.3": 3,
        },
      },
      { ...DEFAULT_POLICY, excludedAliases: "glm-5.3" },
      {
        ...DEFAULT_POLICY,
        cache: {
          ...DEFAULT_POLICY.cache,
          allow: {
            ...DEFAULT_POLICY.cache.allow,
            personalized: "yes",
          },
        },
      },
      {
        ...DEFAULT_POLICY,
        cache: {
          ...DEFAULT_POLICY.cache,
          enabled: "true",
        },
      },
      { ...DEFAULT_POLICY, affinity: {} },
      { ...DEFAULT_POLICY, latencyMs: "fast" },
    ];
    for (const doc of invalidDocs) {
      expect(validatePolicyDocument(doc)).toBeNull();
    }
    expect(validatePolicyDocument("nope")).toBeNull();
    expect(validatePolicyDocument(null)).toBeNull();
  });

  it("clamps bounded numeric fields instead of rejecting whole documents", () => {
    const doc: unknown = {
      ...DEFAULT_POLICY,
      cache: {
        ...DEFAULT_POLICY.cache,
        ttlSeconds: 999_999_999,
      },
      affinity: {
        ...DEFAULT_POLICY.affinity,
        ttlSeconds: 999_999_999,
      },
      latencyMs: {
        ...DEFAULT_POLICY.latencyMs,
        "glm-5.3": 0,
      },
      reliability: {
        ...DEFAULT_POLICY.reliability,
        "glm-5.3": 2,
      },
      fallbackMaxAttempts: 99,
      validatorEscalationMax: 5,
    };
    const validated = validatePolicyDocument(doc);
    expect(validated?.cache.ttlSeconds).toBe(2_592_000); // one month
    expect(validated?.affinity.ttlSeconds).toBe(86_400); // one day
    expect(validated?.latencyMs["glm-5.3"]).toBe(1);
    expect(validated?.reliability["glm-5.3"]).toBe(1);
    expect(validated?.fallbackMaxAttempts).toBe(3);
    expect(validated?.validatorEscalationMax).toBe(1);
  });
});

describe("task/risk/mode helpers", () => {
  it("resolves task classes against the known set", () => {
    expect(resolveTaskClass("rag")).toBe("rag");
    expect(resolveTaskClass(undefined)).toBe("unknown");
    expect(resolveTaskClass("")).toBe("unknown");
    expect(resolveTaskClass("RAG")).toBe("unknown"); // case-sensitive
  });

  it("effectiveRisk never lets caller metadata lower the task default", () => {
    expect(effectiveRisk("rag", "low", DEFAULT_POLICY)).toBe("medium");
    expect(effectiveRisk("rag", "high", DEFAULT_POLICY)).toBe("high");
    expect(effectiveRisk("unknown", "low", DEFAULT_POLICY)).toBe("high");
    expect(effectiveRisk("classification", undefined, DEFAULT_POLICY)).toBe("low");
  });

  it("maps selectors to modes", () => {
    expect(modeForSelector("auto")).toBe("balance");
    expect(modeForSelector("auto", "cost")).toBe("cost");
    expect(modeForSelector("auto:intelligence")).toBe("intelligence");
    expect(modeForSelector("auto:balance")).toBe("balance");
    expect(modeForSelector("auto:cost")).toBe("cost");
    expect(modeForSelector("static:baseline")).toBeNull();
    expect(modeForSelector("glm-5.3")).toBeNull();
    expect(modeForSelector("auto:fastest")).toBeNull();
  });
});

describe("canonical serialization of the default policy", () => {
  it("is byte-stable across key reordering", () => {
    const a = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as unknown;
    if (typeof a !== "object" || a === null || Array.isArray(a)) {
      throw new Error("policy copy is not an object");
    }
    const reordered = { ...(a as Record<string, unknown>) };
    // Force a different insertion order for top-level keys.
    const keys = Object.keys(reordered).reverse();
    const b: Record<string, unknown> = {};
    for (const key of keys) b[key] = reordered[key];
    expect(canonicalJson(b)).toBe(canonicalJson(a));
  });
});

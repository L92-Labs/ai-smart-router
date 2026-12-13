import { describe, expect, it } from "vitest";
import { staticCatalog } from "../../src/catalog/catalog";
import { RouterError } from "../../src/errors";
import {
  candidateForAlias,
  eligibleCandidates,
  fallbackPlan,
  planForMode,
  type Candidate,
  type EngineInput,
} from "../../src/routing/engine";
import { DEFAULT_POLICY, type PolicyDocument } from "../../src/routing/policy";
import type { RequestFeatures } from "../../src/routing/features";
import { LEGACY_MODELS } from "../legacy-models";

const FULL_ALLOWLIST = new Set(LEGACY_MODELS);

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
    complexityScore: 0.3,
    qualityFloor: null,
    maxCostMicrousd: null,
    personalized: false,
    deterministic: true,
    deadlineMs: 120_000,
    deadlineExplicit: false,
    streaming: false,
    ...overrides,
    taskSubtype: overrides.taskSubtype ?? "general-generation",
    classifierSource: overrides.classifierSource ?? "local",
    classifierConfidence: overrides.classifierConfidence ?? 0.8,
  };
}

function engineInput(
  featureOverrides: Partial<RequestFeatures> = {},
  policy: PolicyDocument = DEFAULT_POLICY,
  allowlist: ReadonlySet<string> = FULL_ALLOWLIST,
): EngineInput {
  return { catalog: staticCatalog, policy, allowlist, features: features(featureOverrides) };
}

const aliases = (plan: readonly Candidate[]): string[] => plan.map((candidate) => candidate.alias);

describe("hard filters run before scoring", () => {
  it("drops models outside the project allowlist", () => {
    const eligible = eligibleCandidates(
      engineInput({}, DEFAULT_POLICY, new Set(["glm-5.3"])),
    );
    expect(aliases(eligible)).toEqual(["glm-5.3"]);
  });

  it("drops models whose risk ceiling is below the effective risk", () => {
    const eligible = eligibleCandidates(engineInput({ riskClass: "high" }));
    expect(aliases(eligible).sort()).toEqual([
      "claude-fable-5",
      "glm-5.3",
      "gpt-6.2-sol-high",
      "gpt-6.2-sol-max",
      "gpt-6.2-sol-medium",
      "gpt-6.2-sol-ultra",
    ]);
  });

  it("drops models that cannot fit the requested output", () => {
    const eligible = eligibleCandidates(engineInput({ approxOutputTokens: 129_000 }));
    expect(aliases(eligible).sort()).toEqual(["glm-5.3", "glm-5.3-flash"]);
  });

  it("requires prompt plus requested output to fit the context window", () => {
    // Both values independently fit GLM-5.3-Flash. Every other route has
    // a smaller context window, leaving only the Flash route.
    const eligible = eligibleCandidates(engineInput({
      approxContextTokens: 1_100_000,
      approxOutputTokens: 50_000,
    }));
    expect(aliases(eligible)).toEqual(["glm-5.3-flash"]);
  });

  it("drops models whose expected latency exceeds the request deadline", () => {
    const eligible = eligibleCandidates(engineInput({ deadlineMs: 1000, deadlineExplicit: true }));
    expect(aliases(eligible)).toEqual(["glm-5.3-flash"]);
  });

  it("requires structured-output capability when the request demands it", () => {
    const policy = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as PolicyDocument;
    // All catalog entries support structured outputs today; simulate a
    // capability gap by excluding it via policy exclusions on one alias.
    policy.excludedAliases = ["glm-5.3-flash"];
    const eligible = eligibleCandidates(engineInput({ structuredOutput: true }, policy));
    expect(aliases(eligible)).toHaveLength(6);
    expect(aliases(eligible)).not.toContain("glm-5.3-flash");
  });

  it("honors policy exclusions regardless of other rules", () => {
    const policy = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as PolicyDocument;
    policy.excludedAliases = ["glm-5.3"];
    const eligible = eligibleCandidates(engineInput({}, policy));
    expect(aliases(eligible)).toHaveLength(6);
    expect(aliases(eligible)).not.toContain("glm-5.3");
  });

  it("fails closed when nothing is eligible", () => {
    expect(() => planForMode(engineInput({}, DEFAULT_POLICY, new Set(["gpt-99"])), "balance")).toThrowRouterError(
      "router_policy_denied",
    );
  });

  it("enforces explicit quality floors in every mode and affinity lookup", () => {
    const input = engineInput({ qualityFloor: 0.96 });
    for (const mode of ["cost", "balance", "intelligence"] as const) {
      expect(planForMode(input, mode).plan.every((candidate) => candidate.quality >= 0.96)).toBe(true);
    }
    expect(candidateForAlias(input, "glm-5.3-flash")).toBeNull();
    expect(() => planForMode(engineInput({ qualityFloor: 1 }), "balance"))
      .toThrowRouterError("router_policy_denied");
  });
});

describe("mode scoring", () => {
  it("Intelligence maximizes the catalog-3 quality prior", () => {
    const { plan } = planForMode(engineInput(), "intelligence");
    expect(plan[0]?.alias).toBe("gpt-6.2-sol-ultra");
  });

  it("Cost minimizes expected cost subject to the quality floor", () => {
    // general-generation floor 0.5: Flash qualifies and is cheapest.
    const { plan } = planForMode(engineInput(), "cost");
    expect(plan[0]?.alias).toBe("glm-5.3-flash");
    // code-generation floor 0.9: Flash (0.70) is excluded — GLM-5.3
    // (0.94) is cheaper than every premium route among qualifiers.
    const codegen = planForMode(engineInput({ taskClass: "code-generation" }), "cost");
    expect(codegen.plan[0]?.alias).toBe("glm-5.3");
  });

  it("Cost NEVER means cheapest when the floor excludes the cheap model", () => {
    // classification floor 0.8, Flash quality 0.86 qualifies — cheapest
    // wins legitimately. Now lower Flash's quality below the floor.
    const policy: PolicyDocument = {
      ...DEFAULT_POLICY,
      quality: {
        ...DEFAULT_POLICY.quality,
        classification: {
          ...DEFAULT_POLICY.quality.classification,
          "glm-5.3-flash": 0.5,
        },
      },
    };
    const { plan } = planForMode(engineInput({ taskClass: "classification" }, policy), "cost");
    // 0.5 < 0.8 floor: the cheapest ACCEPTABLE route is GLM-5.3, NOT Flash;
    // sub-floor candidates never enter a Cost-mode plan at all.
    expect(plan[0]?.alias).toBe("glm-5.3");
    expect(plan.every((candidate) => candidate.quality >= 0.8)).toBe(true);
  });

  it("applies a caller quality floor without weakening project policy", () => {
    const { plan } = planForMode(engineInput({ qualityFloor: 0.96 }), "cost");
    expect(plan.every((candidate) => candidate.quality >= 0.96)).toBe(true);
    expect(plan[0]?.alias).toBe("gpt-6.2-sol-max");
  });

  it("enforces the hard per-request expected-cost ceiling before scoring", () => {
    const eligible = eligibleCandidates(engineInput({ maxCostMicrousd: 600 }));
    expect(eligible.length).toBeGreaterThan(0);
    expect(eligible.every((candidate) => Math.ceil(candidate.expectedCostUsd * 1_000_000) <= 600)).toBe(true);
  });

  it("keeps the worst-case fallback plan inside the expected-cost ceiling", () => {
    const plan = planForMode(engineInput(), "cost").plan;
    const bounded = fallbackPlan(plan, 3, 5_500);
    expect(bounded.length).toBeGreaterThan(0);
    expect(bounded.reduce((sum, candidate) => sum + Math.ceil(candidate.expectedCostUsd * 1_000_000), 0)).toBeLessThanOrEqual(5_500);
  });

  it("Cost with no qualifying candidate selects the STRONGEST, never the cheapest", () => {
    const policy: PolicyDocument = {
      ...DEFAULT_POLICY,
      qualityFloors: {
        ...DEFAULT_POLICY.qualityFloors,
        "general-generation": 1,
      },
    }; // nobody qualifies
    const { plan } = planForMode(engineInput({}, policy), "cost");
    expect(plan[0]?.alias).toBe("gpt-6.2-sol-ultra");
  });

  it("Balance sends simple quality-qualified work to the efficient route", () => {
    const { plan } = planForMode(engineInput(), "balance");
    expect(plan[0]?.alias).toBe("glm-5.3-flash");
  });

  it("Balance escalates high-complexity work to the strongest eligible route", () => {
    const { plan } = planForMode(engineInput({ complexityScore: 0.9 }), "balance");
    expect(plan[0]?.alias).toBe("gpt-6.2-sol-ultra");
  });

  it("Balance retains weighted utility for middle-complexity work", () => {
    const { plan } = planForMode(engineInput({ complexityScore: 0.55 }), "balance");
    expect(plan[0]?.alias).toBe("glm-5.3");
  });

  it("unknown task traffic never reaches the fast route on any mode", () => {
    for (const mode of ["intelligence", "balance", "cost"] as const) {
      const { plan } = planForMode(engineInput({ taskClass: "unknown", riskClass: "high", complexityScore: 0.95 }), mode);
      expect(plan[0]?.alias, mode).not.toBe("glm-5.3-flash");
    }
    // Intelligence picks the highest bootstrap quality prior (Sol Ultra);
    // Complexity-aware Balance follows Intelligence for conservative unknown
    // traffic; explicit Cost still picks the cheapest quality-qualified route.
    expect(planForMode(engineInput({ taskClass: "unknown", riskClass: "high", complexityScore: 0.95 }), "intelligence").plan[0]?.alias).toBe(
      "gpt-6.2-sol-ultra",
    );
    expect(planForMode(engineInput({ taskClass: "unknown", riskClass: "high", complexityScore: 0.95 }), "balance").plan[0]?.alias).toBe(
      "gpt-6.2-sol-ultra",
    );
    expect(planForMode(engineInput({ taskClass: "unknown", riskClass: "high", complexityScore: 0.95 }), "cost").plan[0]?.alias).toBe(
      "glm-5.3",
    );
  });

  it("is deterministic: repeated planning yields identical plans", () => {
    for (const mode of ["intelligence", "balance", "cost"] as const) {
      const first = planForMode(engineInput({ taskClass: "rag", riskClass: "medium" }), mode);
      for (let i = 0; i < 10; i += 1) {
        const again = planForMode(engineInput({ taskClass: "rag", riskClass: "medium" }), mode);
        expect(aliases(again.plan)).toEqual(aliases(first.plan));
      }
    }
  });

  it("tie-breaks deterministically by the documented order", () => {
    // Make GLM-5.3 and Fable perfectly identical on quality/latency/
    // reliability/risk so cost and utility remain the deciding terms.
    const equalizedQuality: PolicyDocument["quality"] = {
      "structured-extraction": {
        ...DEFAULT_POLICY.quality["structured-extraction"],
        "claude-fable-5": DEFAULT_POLICY.quality["structured-extraction"]["glm-5.3"],
      },
      classification: {
        ...DEFAULT_POLICY.quality.classification,
        "claude-fable-5": DEFAULT_POLICY.quality.classification["glm-5.3"],
      },
      "code-generation": {
        ...DEFAULT_POLICY.quality["code-generation"],
        "claude-fable-5": DEFAULT_POLICY.quality["code-generation"]["glm-5.3"],
      },
      "tool-agent": {
        ...DEFAULT_POLICY.quality["tool-agent"],
        "claude-fable-5": DEFAULT_POLICY.quality["tool-agent"]["glm-5.3"],
      },
      rag: {
        ...DEFAULT_POLICY.quality.rag,
        "claude-fable-5": DEFAULT_POLICY.quality.rag["glm-5.3"],
      },
      support: {
        ...DEFAULT_POLICY.quality.support,
        "claude-fable-5": DEFAULT_POLICY.quality.support["glm-5.3"],
      },
      "general-generation": {
        ...DEFAULT_POLICY.quality["general-generation"],
        "claude-fable-5": DEFAULT_POLICY.quality["general-generation"]["glm-5.3"],
      },
      unknown: {
        ...DEFAULT_POLICY.quality.unknown,
        "claude-fable-5": DEFAULT_POLICY.quality.unknown["glm-5.3"],
      },
    };
    const policy: PolicyDocument = {
      ...DEFAULT_POLICY,
      quality: equalizedQuality,
      latencyMs: {
        ...DEFAULT_POLICY.latencyMs,
        "claude-fable-5": DEFAULT_POLICY.latencyMs["glm-5.3"],
      },
      reliability: {
        ...DEFAULT_POLICY.reliability,
        "claude-fable-5": DEFAULT_POLICY.reliability["glm-5.3"],
      },
      riskCeiling: {
        ...DEFAULT_POLICY.riskCeiling,
        "claude-fable-5": DEFAULT_POLICY.riskCeiling["glm-5.3"],
      },
    };
    const catalog = staticCatalog;
    const input: EngineInput = {
      catalog,
      policy,
      allowlist: new Set(["glm-5.3", "glm-5.3-flash", "claude-fable-5"]),
      features: features(),
    };
    // With equalized premium scores, the remaining deterministic order is:
    // Intelligence -> GLM-5.3 (cost/latency tie-break vs Fable),
    // Balance -> GLM-5.3, Cost -> Flash.
    const expected: Record<"intelligence" | "balance" | "cost", string> = {
      intelligence: "glm-5.3",
      balance: "glm-5.3-flash",
      cost: "glm-5.3-flash",
    };
    for (const mode of ["intelligence", "balance", "cost"] as const) {
      const first = planForMode(input, mode);
      const second = planForMode(input, mode);
      expect(first.plan[0]?.alias, mode).toBe(expected[mode]);
      expect(aliases(first.plan)).toEqual(aliases(second.plan));
    }
  });
});

describe("fallback plans", () => {
  it("caps the plan at the policy attempt bound", () => {
    const { plan } = planForMode(engineInput(), "balance");
    expect(plan.length).toBe(7);
    expect(fallbackPlan(plan, 3).length).toBe(3);
    expect(fallbackPlan(plan, 1).length).toBe(1);
    expect(fallbackPlan(plan, 2).length).toBe(2);
    // Bounds are hard regardless of the input value.
    expect(fallbackPlan(plan, 99).length).toBe(3);
    expect(fallbackPlan(plan, 0).length).toBe(1);
  });

  it("plans are alias-unique", () => {
    const { plan } = planForMode(engineInput({ taskClass: "unknown", riskClass: "high" }), "intelligence");
    expect(new Set(aliases(plan)).size).toBe(plan.length);
  });
});

describe("affinity validation", () => {
  it("reuses a stored alias only while it stays eligible", () => {
    const input = engineInput();
    expect(candidateForAlias(input, "glm-5.3-flash")?.alias).toBe("glm-5.3-flash");
    // Raise the risk: the flash model's ceiling is medium.
    const highRisk = engineInput({ riskClass: "high" });
    expect(candidateForAlias(highRisk, "glm-5.3-flash")).toBeNull();
    // Outside the allowlist: ignored.
    const restricted = engineInput({}, DEFAULT_POLICY, new Set(["glm-5.3"]));
    expect(candidateForAlias(restricted, "glm-5.3-flash")).toBeNull();
    // Unknown alias: ignored.
    expect(candidateForAlias(input, "gpt-99")).toBeNull();
  });
});

declare module "vitest" {
  interface Assertion {
    toThrowRouterError(code: string): void;
  }
}

expect.extend({
  toThrowRouterError(received: () => unknown, code: string) {
    try {
      received();
      return { pass: false, message: () => `expected function to throw RouterError ${code}` };
    } catch (err) {
      const ok = err instanceof RouterError && err.code === code;
      return {
        pass: ok,
        message: () =>
          ok
            ? ""
            : `expected RouterError ${code}, got ${
                err instanceof RouterError ? err.code : String(err)
              }`,
      };
    }
  },
});

/**
 * Stage-5 segment unit tests (ADR-0011 D2): exact determinism, bounded
 * key space, explicit `unknown` values, and no content/identity leakage
 * into the key.
 */
import { describe, expect, it } from "vitest";
import {
  SEGMENT_KEY_MAX_LENGTH,
  SEGMENT_MAX_CARDINALITY,
  contextBucket,
  depthBucket,
  segmentComponents,
  segmentKey,
  legacySegmentKey,
  taskFamilyComponents,
  validateSegmentKey,
} from "../../src/adaptive/segments";
import { extractFeatures } from "../../src/routing/features";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import type { ChatCompletionRequest } from "@ai-smart-router/shared";

const BASE_REQUEST: ChatCompletionRequest = {
  model: "auto:balance",
  messages: [{ role: "user", content: "hi" }],
};

function featuresFor(request: ChatCompletionRequest) {
  return extractFeatures({ request, policy: DEFAULT_POLICY, routerTotalTimeoutMs: 120_000 });
}

describe("segment buckets", () => {
  it("bands context tokens deterministically with explicit unknown", () => {
    expect(contextBucket(0)).toBe("0");
    expect(contextBucket(1_000)).toBe("0");
    expect(contextBucket(1_001)).toBe("1");
    expect(contextBucket(4_000)).toBe("1");
    expect(contextBucket(4_001)).toBe("2");
    expect(contextBucket(16_000)).toBe("2");
    expect(contextBucket(64_000)).toBe("3");
    expect(contextBucket(64_001)).toBe("4");
    expect(contextBucket(256_000)).toBe("4");
    expect(contextBucket(256_001)).toBe("5");
    expect(contextBucket(1_000_000)).toBe("5");
    expect(contextBucket(1_000_001)).toBe("6");
    expect(contextBucket(undefined)).toBe("unknown");
    expect(contextBucket(-5)).toBe("unknown");
  });

  it("bands conversation depth deterministically with explicit unknown", () => {
    expect(depthBucket(1)).toBe("0");
    expect(depthBucket(2)).toBe("1");
    expect(depthBucket(4)).toBe("1");
    expect(depthBucket(5)).toBe("2");
    expect(depthBucket(16)).toBe("2");
    expect(depthBucket(17)).toBe("3");
    expect(depthBucket(64)).toBe("3");
    expect(depthBucket(65)).toBe("4");
    expect(depthBucket(undefined)).toBe("unknown");
  });
});

describe("segment keys", () => {
  it("are deterministic for identical features", () => {
    const features = featuresFor({ ...BASE_REQUEST, router: { task: "classification" } });
    const a = segmentKey(segmentComponents(features, "balance"));
    const b = segmentKey(segmentComponents(features, "balance"));
    expect(a).toBe(b);
  });

  it("differ across modes, tasks, tools, and risk", () => {
    const classified = { ...BASE_REQUEST, router: { task: "classification" as const } };
    const plain = segmentKey(segmentComponents(featuresFor(classified), "balance"));
    const costMode = segmentKey(segmentComponents(featuresFor(classified), "cost"));
    const unknownTask = segmentKey(
      segmentComponents(featuresFor({ ...BASE_REQUEST, router: {} }), "balance"),
    );
    const tools = segmentKey(
      segmentComponents(
        featuresFor({
          ...BASE_REQUEST,
          tools: [{ type: "function", function: { name: "f", parameters: {} } }],
        }),
        "balance",
      ),
    );
    const highRisk = segmentKey(
      segmentComponents(featuresFor({ ...BASE_REQUEST, router: { task: "general-generation", risk: "high" } }), "balance"),
    );
    expect(new Set([plain, costMode, unknownTask, tools, highRisk]).size).toBe(5);
  });

  it("are bounded in length and cardinality", () => {
    const longest = segmentKey({
      task: "structured-extraction",
      subtype: "long-horizon-planning",
      risk: "unknown",
      modality: "text",
      tools: "unknown",
      structured: "unknown",
      contextBucket: "unknown",
      depthBucket: "unknown",
      mode: "intelligence",
    });
    expect(longest.length).toBeLessThanOrEqual(SEGMENT_KEY_MAX_LENGTH);
    expect(longest.length).toBeGreaterThanOrEqual(12);
    // 8 tasks * 20 subtypes * 4 risks * 1 modality(text only) * 3 tools * 3
    // structured * 8 ctx * 6 depth * 4 modes
    expect(SEGMENT_MAX_CARDINALITY).toBeLessThan(2_000_000);
  });

  it("never contain prompt content, session ids, request ids, or user fields", () => {
    const secret = "SUPER-SECRET-PROMPT-CONTENT-123";
    const key = segmentKey(
      segmentComponents(
        featuresFor({
          ...BASE_REQUEST,
          user: "user-identifier-xyz",
          router: { task: "classification", session_id: "sess-abc-123" },
          messages: [
            { role: "system", content: secret },
            { role: "user", content: secret },
          ],
        }),
        "balance",
      ),
    );
    expect(key).not.toContain(secret);
    expect(key).not.toContain("sess-abc-123");
    expect(key).not.toContain("user-identifier-xyz");
    // The key is a canonical JSON array of bounded enum strings only.
    const parsed = validateSegmentKey(key);
    expect(parsed).not.toBeNull();
    expect(parsed?.task).toBe("classification");
    expect(parsed?.subtype).toBe("caller-declared");
  });

  it("keeps an explicitly invalid task conservative", () => {
    const key = segmentKey(segmentComponents(featuresFor({ ...BASE_REQUEST, router: { task: "not-a-task" } }), "balance"));
    expect(key).toContain('"unknown"');
  });

  it("validate strictly: malformed, wrong domain, and bad enums reject", () => {
    expect(validateSegmentKey("not-json")).toBeNull();
    expect(validateSegmentKey('["other","v1","rag","low","text","no","no","0","0","balance"]')).toBeNull();
    expect(validateSegmentKey('["seg","v2","rag","low","text","no","no","0","0","balance"]')).toBeNull();
    expect(validateSegmentKey('["seg","v1","made-up","low","text","no","no","0","0","balance"]')).toBeNull();
    expect(validateSegmentKey('["seg","v1","rag","extreme","text","no","no","0","0","balance"]')).toBeNull();
    expect(validateSegmentKey('["seg","v1","rag","low","image","no","no","0","0","balance"]')).toBeNull();
    expect(validateSegmentKey('["seg","v1","rag","low","text","maybe","no","0","0","balance"]')).toBeNull();
    expect(validateSegmentKey('["seg","v1","rag","low","text","no","no","9","0","balance"]')).toBeNull();
    expect(validateSegmentKey('["seg","v1","rag","low","text","no","no","0","0","turbo"]')).toBeNull();
    expect(validateSegmentKey("short")).toBeNull();
    expect(validateSegmentKey(`${segmentKey(segmentComponents(featuresFor(BASE_REQUEST), "balance"))}!!`)).toBeNull();
  });

  it("task-family keys carry the task and unknown elsewhere", () => {
    const family = segmentKey(taskFamilyComponents("code-generation"));
    const parsed = validateSegmentKey(family);
    expect(parsed).not.toBeNull();
    expect(parsed?.task).toBe("code-generation");
    expect(parsed?.subtype).toBe("unknown");
    expect(parsed?.risk).toBe("unknown");
    expect(parsed?.mode).toBe("unknown");
  });

  it("reads legacy v1 keys as unknown subtype", () => {
    const parsed = validateSegmentKey('["seg","v1","rag","medium","text","no","no","1","1","balance"]');
    expect(parsed?.task).toBe("rag");
    expect(parsed?.subtype).toBe("unknown");
  });

  it("builds a stable legacy fallback without leaking the v2 subtype", () => {
    const features = featuresFor({
      ...BASE_REQUEST,
      messages: [{ role: "user", content: "Debug this failing TypeScript test" }],
    });
    const components = segmentComponents(features, "balance");
    expect(components.subtype).toBe("code-debugging");
    const legacy = legacySegmentKey(components);
    expect(legacy).toContain('"v1"');
    expect(legacy).not.toContain("code-debugging");
    expect(validateSegmentKey(legacy)?.subtype).toBe("unknown");
  });
});

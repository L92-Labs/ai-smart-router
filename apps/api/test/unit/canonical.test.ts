import { describe, expect, it } from "vitest";
import { canonicalJson, hmacMessage, hmacSha256Hex, policyMajorVersion, sha256Hex } from "../../src/util/canonical";

describe("canonicalJson", () => {
  it("sorts object keys recursively and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1, 2], c: true } })).toBe(
      '{"a":{"c":true,"d":[3,1,2]},"b":1}',
    );
  });

  it("is order-insensitive for structurally equal values", () => {
    const a = { model: "m", messages: [{ role: "user", content: "hi" }], z: 1 };
    const b = { z: 1, messages: [{ role: "user", content: "hi" }], model: "m" };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it("drops undefined values and handles null/scalars", () => {
    expect(canonicalJson({ a: undefined, b: null, c: 0, d: false, e: "" })).toBe(
      '{"b":null,"c":0,"d":false,"e":""}',
    );
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson(42)).toBe("42");
    expect(canonicalJson(null)).toBe("null");
  });
});

describe("sha256Hex / hmacSha256Hex", () => {
  it("matches known vectors", async () => {
    // SHA-256("") well-known digest.
    expect(await sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    // HMAC-SHA256 RFC 4231 test case 2.
    expect(await hmacSha256Hex("Jefe", "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });

  it("is deterministic and key-sensitive", async () => {
    const a1 = await hmacSha256Hex("k1", "same message");
    const a2 = await hmacSha256Hex("k1", "same message");
    const b = await hmacSha256Hex("k2", "same message");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toMatch(/^[0-9a-f]{64}$/);
  });

  it("encodes HMAC tuples unambiguously", () => {
    const a = hmacMessage(["a", "b|c"]);
    const b = hmacMessage(["a|b", "c"]);
    expect(a).not.toBe(b);
  });
});

describe("policyMajorVersion", () => {
  it("parses v<seq> versions and rejects everything else", () => {
    expect(policyMajorVersion("v2")).toBe(2);
    expect(policyMajorVersion("v10")).toBe(10);
    expect(policyMajorVersion("v0")).toBeNull();
    expect(policyMajorVersion("v")).toBeNull();
    expect(policyMajorVersion("2")).toBeNull();
    expect(policyMajorVersion("v2.1")).toBeNull();
    expect(policyMajorVersion("static-1")).toBeNull();
  });
});

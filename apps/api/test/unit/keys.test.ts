import { describe, expect, it } from "vitest";
import {
  constantTimeEqualHex,
  generateProjectKey,
  hashKeySecret,
  newSaltHex,
  parseProjectKey,
} from "../../src/auth/keys";

describe("project key parsing", () => {
  it("round-trips a generated key", async () => {
    const generated = await generateProjectKey();
    const parsed = parseProjectKey(generated.full);
    expect(parsed).not.toBeNull();
    expect(parsed?.prefix).toBe(generated.prefix);
    expect(parsed?.secret).toBe(generated.secret);
  });

  it("accepts a well-formed key", () => {
    const parsed = parseProjectKey(
      "asr_abcdefghij_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
    );
    expect(parsed).toEqual({ prefix: "abcdefghij", secret: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq" });
  });

  it.each([
    "",
    undefined,
    null,
    "asr_short_secret",
    "asr_abcdefghij_too-short",
    "asr_abcdefghij_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq-extra",
    "sk-short",
    "asr_ABCDEFGHIJ_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
  ])("rejects malformed key %j", (raw) => {
    expect(parseProjectKey(raw)).toBeNull();
  });
});

describe("key hashing", () => {
  it("is deterministic for the same salt and secret", async () => {
    const a = await hashKeySecret("aa", "secret");
    const b = await hashKeySecret("aa", "secret");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs across salts and secrets", async () => {
    const base = await hashKeySecret("aa", "secret");
    const otherSalt = await hashKeySecret("bb", "secret");
    const otherSecret = await hashKeySecret("aa", "secret2");
    expect(base).not.toBe(otherSalt);
    expect(base).not.toBe(otherSecret);
  });

  it("generates unique salts", () => {
    expect(newSaltHex()).not.toBe(newSaltHex());
  });
});

describe("constantTimeEqualHex", () => {
  it("accepts equal digests and rejects different or malformed ones", async () => {
    const salt = newSaltHex();
    const h1 = await hashKeySecret(salt, "secret-one");
    const h2 = await hashKeySecret(salt, "secret-two");
    expect(constantTimeEqualHex(h1, h1)).toBe(true);
    expect(constantTimeEqualHex(h1, h2)).toBe(false);
    expect(constantTimeEqualHex(h1, "")).toBe(false);
    expect(constantTimeEqualHex("zz", "zz")).toBe(false);
    expect(constantTimeEqualHex(h1, h1.slice(0, 62))).toBe(false);
  });
});

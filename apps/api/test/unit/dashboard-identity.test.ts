import { describe, expect, it } from "vitest";
import {
  accessIdentityFromHeaders,
  stripAccessHeaders,
} from "../../src/dashboard/identity";

describe("dashboard identity envelope", () => {
  it("normalizes a bounded Access identity", () => {
    expect(accessIdentityFromHeaders(new Headers({
      "x-asr-access-email": " Operator@Example.com ",
      "x-asr-access-name": "Operator",
      "x-asr-access-user-uuid": "uuid-1",
    }))).toEqual({ email: "operator@example.com", name: "Operator", userUuid: "uuid-1" });
  });

  it("rejects missing and control-character identities", () => {
    expect(accessIdentityFromHeaders(new Headers())).toBeNull();
    const headers = new Headers();
    headers.set("x-asr-access-email", "not-an-email");
    expect(accessIdentityFromHeaders(headers)).toBeNull();
  });

  it("removes internal identity and browser authorization headers", () => {
    const clean = stripAccessHeaders(new Headers({
      authorization: "Bearer browser-token",
      "x-asr-access-email": "operator@example.com",
      accept: "application/json",
    }));
    expect(clean.get("authorization")).toBeNull();
    expect(clean.get("x-asr-access-email")).toBeNull();
    expect(clean.get("accept")).toBe("application/json");
  });
});

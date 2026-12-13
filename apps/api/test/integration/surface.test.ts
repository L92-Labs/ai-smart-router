import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeD1 } from "../fakes";
import {
  chatRequest,
  makeEnv,
  readJson,
  request,
  seedKey,
  seedProject,
  type RouterErrorEnvelope,
  type TestHarness,
} from "../helpers";

let h: TestHarness;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h = makeEnv();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("public scaffold routes are gone", () => {
  it("returns 404 for /kv and /r2 (no unauthenticated storage access)", async () => {
    const kv = await request(h.env, "/kv");
    expect(kv.status).toBe(404);
    const r2List = await request(h.env, "/r2");
    expect(r2List.status).toBe(404);
    const r2Put = await request(h.env, "/r2/some-key", { method: "POST", body: "x" });
    expect(r2Put.status).toBe(404);
  });
});

describe("stable router envelope on /v1", () => {
  it("returns the router envelope with request id for unknown /v1 paths", async () => {
    const res = await request(h.env, "/v1/nonexistent");
    expect(res.status).toBe(404);
    const json = await readJson<RouterErrorEnvelope>(res);
    expect(json.error.type).toBe("router_error");
    expect(json.error.code).toBe("router_not_found");
    expect(json.error.request_id).toMatch(/.+/);
    expect(res.headers.get("x-router-request-id")).toBe(json.error.request_id);
  });

  it("returns the router envelope with request id for unexpected internal errors", async () => {
    class ExplodingD1 extends FakeD1 {
      prepare(_sql: string): never {
        throw new Error("database exploded");
      }
    }
    const broken = makeEnv({ DB: new ExplodingD1() });
    // Any bearer token: the D1 explosion happens during authentication.
    const res = await request(broken.env, "/v1/models", {
      headers: { authorization: "Bearer asr_abcdefghij_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq" },
    });
    expect(res.status).toBe(500);
    const json = await readJson<RouterErrorEnvelope>(res);
    expect(json.error.type).toBe("router_error");
    expect(json.error.code).toBe("router_internal_error");
    expect(json.error.message).toBe("internal error");
    expect(json.error.request_id).toMatch(/.+/);
    expect(res.headers.get("x-router-request-id")).toBe(json.error.request_id);
    expect(JSON.stringify(json)).not.toContain("database exploded");
  });
});

describe("inbound x-request-id validation", () => {
  it("echoes a valid inbound id as the router request id", async () => {
    await seedProject(h.d1, { id: "p-rid" });
    const key = await seedKey(h.d1, "p-rid");
    const res = await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "hi" }],
    }, { headers: { "x-request-id": "client-trace_01" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-router-request-id")).toBe("client-trace_01");
  });

  it("replaces oversized, spaced, or non-printable ids with a fresh UUID", async () => {
    await seedProject(h.d1, { id: "p-rid2" });
    const key = await seedKey(h.d1, "p-rid2");
    const send = (id: string) =>
      chatRequest(h.env, key, {
        model: "auto:balance",
        messages: [{ role: "user", content: "hi" }],
      }, { headers: { "x-request-id": id } });

    for (const bad of ["x".repeat(200), "has spaces inside", "tab\tid", "unicode-é-id", "id;other"]) {
      const res = await send(bad);
      expect(res.status).toBe(200);
      const echoed = res.headers.get("x-router-request-id") ?? "";
      expect(echoed).not.toBe(bad);
      expect(echoed).toMatch(UUID_RE);
    }
  });
});

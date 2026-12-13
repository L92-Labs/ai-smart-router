import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const body = { model: "auto:balance", messages: [{ role: "user", content: "hi" }] };

describe("authentication isolation", () => {
  it("rejects missing, malformed, and unknown credentials", async () => {
    expect((await chatRequest(h.env, null, body)).status).toBe(401);
    expect((await chatRequest(h.env, "not-a-key", body)).status).toBe(401);

    const projectId = await seedProject(h.d1);
    const key = await seedKey(h.d1, projectId);
    const wrongSecret = `asr_${key.split("_")[1]}_${"A".repeat(43)}`;
    expect((await chatRequest(h.env, wrongSecret, body)).status).toBe(401);

    const unknownPrefix = `asr_${"z".repeat(10)}_${"A".repeat(43)}`;
    expect((await chatRequest(h.env, unknownPrefix, body)).status).toBe(401);
  });

  it("returns the router error envelope with request id and WWW-Authenticate", async () => {
    const res = await chatRequest(h.env, null, body);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    const json = await readJson<RouterErrorEnvelope>(res);
    expect(json.error.type).toBe("router_error");
    expect(json.error.code).toBe("router_auth_invalid");
    expect(json.error.request_id).toMatch(/.+/);
    expect(res.headers.get("x-router-request-id")).toBe(json.error.request_id);
  });

  it("accepts a valid key and records last use", async () => {
    const projectId = await seedProject(h.d1);
    const key = await seedKey(h.d1, projectId);
    const res = await chatRequest(h.env, key, body);
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(h.d1.touchedKeys.length).toBe(1));
  });

  it("rejects revoked keys and disabled projects with distinct codes", async () => {
    const active = await seedProject(h.d1, { id: "p-revoked" });
    const revokedKey = await seedKey(h.d1, active, { status: "revoked" });
    const res1 = await chatRequest(h.env, revokedKey, body);
    expect(res1.status).toBe(401);
    expect((await readJson<RouterErrorEnvelope>(res1)).error.code).toBe(
      "router_key_revoked",
    );

    await seedProject(h.d1, { id: "p-disabled", status: "disabled" });
    const disabledKey = await seedKey(h.d1, "p-disabled");
    const res2 = await chatRequest(h.env, disabledKey, body);
    expect(res2.status).toBe(403);
    expect((await readJson<RouterErrorEnvelope>(res2)).error.code).toBe(
      "router_project_disabled",
    );
  });

  it("scopes model access to the authenticated project (cross-project isolation)", async () => {
    await seedProject(h.d1, {
      id: "p-a",
      allowlist: ["glm-5.3", "glm-5.3-flash"],
    });
    await seedProject(h.d1, {
      id: "p-b",
      allowlist: ["glm-5.3"],
    });
    const keyA = await seedKey(h.d1, "p-a");
    const keyB = await seedKey(h.d1, "p-b");

    // Project B's only alias is denied for project A's key.
    const denied = await chatRequest(h.env, keyA, {
      model: "claude-fable-5",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(denied.status).toBe(403);
    expect((await readJson<RouterErrorEnvelope>(denied)).error.code).toBe(
      "router_policy_denied",
    );

    // Same alias succeeds for a key whose project allows it and policy
    // permits it under hard filters.
    const allowed = await chatRequest(h.env, keyA, {
      model: "glm-5.3",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("x-router-model")).toBe("glm-5.3");

    // Project B cannot use the alias project A can.
    const deniedB = await chatRequest(h.env, keyB, {
      model: "glm-5.3-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(deniedB.status).toBe(403);

    // /v1/models is scoped per key's project.
    type ModelsBody = { data: Array<{ id: string }> };
    const modelsA = await readJson<ModelsBody>(
      await request(h.env, "/v1/models", { headers: { authorization: `Bearer ${keyA}` } }),
    );
    const modelsB = await readJson<ModelsBody>(
      await request(h.env, "/v1/models", { headers: { authorization: `Bearer ${keyB}` } }),
    );
    expect(modelsA.data.map((m) => m.id).sort()).toEqual(["glm-5.3", "glm-5.3-flash"]);
    expect(modelsB.data.map((m) => m.id)).toEqual(["glm-5.3"]);
  });

  it("rejects spoofed gateway/router control headers before authentication", async () => {
    const res = await request(h.env, "/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer asr_abcdefghij_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
        "cf-aig-skip-cache": "false",
      },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
    expect((await readJson<RouterErrorEnvelope>(res)).error.code).toBe(
      "router_forbidden_header",
    );

    const res2 = await request(h.env, "/v1/models", {
      headers: { "x-router-model": "evil" },
    });
    expect(res2.status).toBe(400);
    expect((await readJson<RouterErrorEnvelope>(res2)).error.code).toBe(
      "router_forbidden_header",
    );
  });

  it("never logs key material or message content", async () => {
    const projectId = await seedProject(h.d1);
    const key = await seedKey(h.d1, projectId);
    await chatRequest(h.env, key, {
      model: "auto:balance",
      messages: [{ role: "user", content: "TOP-SECRET-PROMPT-CONTENT" }],
    });
    const logged = (console.log as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => String(call[0]))
      .join("\n");
    expect(logged).not.toContain(key);
    expect(logged).not.toContain("TOP-SECRET-PROMPT-CONTENT");
    expect(logged).not.toContain("test-only-openrouter-key");
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { FakeD1 } from "../fakes";
import {
  BUILTIN_ROUTING_PROFILES,
  D1RoutingProfileStore,
  isModelPool,
  isProfileId,
  parseProviderPool,
  resolveRoutingProfile,
} from "../../src/routing/profiles";

let d1: FakeD1;

beforeEach(() => {
  d1 = new FakeD1();
});

describe("profile validation", () => {
  it("accepts slugs and rejects everything else", () => {
    expect(isProfileId("plan-first")).toBe(true);
    expect(isProfileId("a")).toBe(true);
    expect(isProfileId("Plan")).toBe(false);
    expect(isProfileId("-nope")).toBe(false);
    expect(isProfileId(42)).toBe(false);
  });

  it("accepts only known model pools", () => {
    expect(isModelPool("glm")).toBe(true);
    expect(isModelPool("all")).toBe(true);
    expect(isModelPool("zai")).toBe(false);
  });

  it("validates provider pools: known lanes, unique, 1..4", () => {
    expect(parseProviderPool(["zai"])).toEqual(["zai"]);
    expect(parseProviderPool(["zai", "openai", "anthropic"])).toEqual(["zai", "openai", "anthropic"]);
    expect(parseProviderPool([])).toBeNull();
    expect(parseProviderPool(["zai", "zai"])).toBeNull();
    expect(parseProviderPool(["curseur"])).toBeNull();
    expect(parseProviderPool(["zai", "openai", "anthropic", "openrouter", "zai"])).toBeNull();
  });
});

describe("D1RoutingProfileStore", () => {
  const base = {
    projectId: "p1",
    actorPseudonym: "op",
    reason: "scenario",
    nowMs: 1_000,
  };

  it("upserts profiles and moves the default", async () => {
    const store = new D1RoutingProfileStore(d1 as unknown as D1Database);
    await store.set({ ...base, profileId: "plan-first", modelPool: "glm", providerPool: ["zai"], isDefault: true });
    await store.set({ ...base, profileId: "frontier", modelPool: "anthropic", providerPool: ["anthropic", "openrouter"], isDefault: true, nowMs: 2_000 });
    const profiles = await store.list("p1");
    expect(profiles.map((p) => [p.profileId, p.isDefault])).toEqual([
      ["frontier", true],
      ["plan-first", false],
    ]);
    expect(await store.getDefaultProfileId("p1")).toBe("frontier");
    const audit = await store.listAudit("p1");
    expect(audit).toHaveLength(2);
  });

  it("reports unchanged writes without an audit row", async () => {
    const store = new D1RoutingProfileStore(d1 as unknown as D1Database);
    await store.set({ ...base, profileId: "a", modelPool: "glm", providerPool: ["zai"], isDefault: false });
    const again = await store.set({ ...base, profileId: "a", modelPool: "glm", providerPool: ["zai"], isDefault: false });
    expect(again.changed).toBe(false);
    expect(await store.listAudit("p1")).toHaveLength(1);
  });

  it("unmarking the current default clears the project pointer (Codex P2)", async () => {
    const store = new D1RoutingProfileStore(d1 as unknown as D1Database);
    await store.set({ ...base, profileId: "a", modelPool: "all", providerPool: ["zai", "openrouter"], isDefault: true });
    expect(await store.getDefaultProfileId("p1")).toBe("a");
    // Operator unchecks "default": the flag drops AND the pointer clears.
    await store.set({ ...base, profileId: "a", modelPool: "all", providerPool: ["zai", "openrouter"], isDefault: false, nowMs: 2_000 });
    const row = await store.get("p1", "a");
    expect(row?.isDefault).toBe(false);
    expect(await store.getDefaultProfileId("p1")).toBeNull();
    const resolved = await resolveRoutingProfile({ db: d1 as unknown as D1Database, projectId: "p1", callerProfile: undefined });
    expect(resolved.profile).toBeNull();
    // Re-marking moves the pointer back.
    await store.set({ ...base, profileId: "a", modelPool: "all", providerPool: ["zai", "openrouter"], isDefault: true, nowMs: 3_000 });
    expect(await store.getDefaultProfileId("p1")).toBe("a");
  });

  it("deletes profiles and clears a default pointing at them", async () => {
    const store = new D1RoutingProfileStore(d1 as unknown as D1Database);
    await store.set({ ...base, profileId: "a", modelPool: "all", providerPool: ["zai", "openrouter"], isDefault: true });
    const deleted = await store.delete({ ...base, profileId: "a", nowMs: 2_000 });
    expect(deleted).toBe(true);
    expect(await store.list("p1")).toEqual([]);
    expect(await store.getDefaultProfileId("p1")).toBeNull();
    expect((await store.listAudit("p1"))[0]?.afterJson).toBeNull();
    expect(await store.delete({ ...base, profileId: "ghost", nowMs: 3_000 })).toBe(false);
  });
});

describe("resolveRoutingProfile", () => {
  const base = { projectId: "p1", actorPseudonym: "op", reason: "scenario", nowMs: 1_000 };

  it("caller selection wins and unknown ids are reported, never guessed", async () => {
    const store = new D1RoutingProfileStore(d1 as unknown as D1Database);
    await store.set({ ...base, profileId: "default-one", modelPool: "glm", providerPool: ["zai"], isDefault: true });
    await store.set({ ...base, profileId: "frontier", modelPool: "anthropic", providerPool: ["anthropic"], isDefault: false });

    const caller = await resolveRoutingProfile({ db: d1 as unknown as D1Database, projectId: "p1", callerProfile: "frontier" });
    expect(caller.profile?.modelPool).toBe("anthropic");
    expect(caller.unknownCallerProfile).toBe(false);

    const unknown = await resolveRoutingProfile({ db: d1 as unknown as D1Database, projectId: "p1", callerProfile: "nope" });
    expect(unknown.profile).toBeNull();
    expect(unknown.unknownCallerProfile).toBe(true);

    const fallback = await resolveRoutingProfile({ db: d1 as unknown as D1Database, projectId: "p1", callerProfile: undefined });
    expect(fallback.profile?.id).toBe("default-one");
    expect(fallback.unknownCallerProfile).toBe(false);
  });

  it("falls back to built-in scenarios and lets custom rows shadow them", async () => {
    const db = d1 as unknown as D1Database;
    const store = new D1RoutingProfileStore(db);
    // No rows at all: built-ins resolve by id.
    const builtIn = await resolveRoutingProfile({ db, projectId: "p9", callerProfile: "plan-first" });
    expect(builtIn.profile).toEqual({
      id: "plan-first",
      modelPool: "glm",
      providerPool: ["zai", "openrouter"],
    });
    expect(builtIn.unknownCallerProfile).toBe(false);

    // A custom row with the same id shadows the built-in.
    await store.set({ ...base, projectId: "p9", profileId: "plan-first", modelPool: "all", providerPool: ["anthropic", "openrouter"], isDefault: true });
    const shadowed = await resolveRoutingProfile({ db, projectId: "p9", callerProfile: "plan-first" });
    expect(shadowed.profile?.modelPool).toBe("all");
    expect(shadowed.profile?.providerPool).toEqual(["anthropic", "openrouter"]);

    // A truly unknown id is still reported.
    const unknown = await resolveRoutingProfile({ db, projectId: "p9", callerProfile: "still-nope" });
    expect(unknown.unknownCallerProfile).toBe(true);
  });

  it("a built-in id can be the project default without a D1 row", async () => {
    await d1.prepare("UPDATE projects SET default_profile_id = ?2 WHERE id = ?1").bind("p1", "frontier").run();
    const resolved = await resolveRoutingProfile({ db: d1 as unknown as D1Database, projectId: "p1", callerProfile: undefined });
    expect(resolved.profile?.id).toBe("frontier");
    expect(resolved.profile?.providerPool).toEqual(["anthropic", "openrouter"]);
    expect(BUILTIN_ROUTING_PROFILES.length).toBeGreaterThanOrEqual(4);
  });

  it("degrades to no profile on store failure", async () => {
    const broken = {
      prepare: () => {
        throw new Error("d1 down");
      },
    } as unknown as D1Database;
    const result = await resolveRoutingProfile({ db: broken, projectId: "p", callerProfile: undefined });
    expect(result).toEqual({ profile: null, unknownCallerProfile: false });
  });
});

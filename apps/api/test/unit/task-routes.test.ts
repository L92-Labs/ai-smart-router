import { beforeEach, describe, expect, it } from "vitest";
import { FakeD1 } from "../fakes";
import {
  D1TaskRouteStore,
  isTaskRouteKey,
  operatorPinFor,
  resolveTaskRoutes,
} from "../../src/routing/task-routes";

let d1: FakeD1;

beforeEach(() => {
  d1 = new FakeD1();
});

describe("operatorPinFor", () => {
  const routes = {
    "code-generation": "glm-5.3",
    "ui-implementation": "claude-opus-5.5",
    rag: "gpt-6.2-sol-high",
  };

  it("prefers the fine subtype key over the family key", () => {
    expect(operatorPinFor(routes, "code-generation", "ui-implementation")).toBe("claude-opus-5.5");
  });

  it("falls back to the family key when no subtype pin exists", () => {
    expect(operatorPinFor(routes, "code-generation", "code-review")).toBe("glm-5.3");
  });

  it("never resolves caller-declared through subtype pins", () => {
    expect(operatorPinFor(routes, "general-generation", "caller-declared")).toBeNull();
  });
});

describe("isTaskRouteKey", () => {
  it("accepts task families and subtypes, rejects everything else", () => {
    expect(isTaskRouteKey("code-generation")).toBe(true);
    expect(isTaskRouteKey("ui-implementation")).toBe(true);
    expect(isTaskRouteKey("unknown")).toBe(true);
    expect(isTaskRouteKey("not-a-task")).toBe(false);
    expect(isTaskRouteKey(42)).toBe(false);
  });
});

describe("D1TaskRouteStore", () => {
  it("upserts pins with audit rows carrying the previous value", async () => {
    const store = new D1TaskRouteStore(d1 as unknown as D1Database);
    const first = await store.set({
      projectId: "p1",
      taskKey: "ui-implementation",
      alias: "glm-5.3",
      actorPseudonym: "op_1",
      reason: "initial pin",
      nowMs: 1_000,
    });
    expect(first).toEqual({ changed: true, oldAlias: null });
    const second = await store.set({
      projectId: "p1",
      taskKey: "ui-implementation",
      alias: "claude-opus-5.5",
      actorPseudonym: "op_1",
      reason: "upgrade to opus",
      nowMs: 2_000,
    });
    expect(second).toEqual({ changed: true, oldAlias: "glm-5.3" });
    const rows = await store.list("p1");
    expect(rows).toEqual([
      { taskKey: "ui-implementation", alias: "claude-opus-5.5", updatedAt: 2_000, updatedBy: "op_1" },
    ]);
    const audit = await store.listAudit("p1");
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ taskKey: "ui-implementation", oldAlias: "glm-5.3", newAlias: "claude-opus-5.5" });
  });

  it("treats a same-value write as unchanged without an audit row", async () => {
    const store = new D1TaskRouteStore(d1 as unknown as D1Database);
    await store.set({ projectId: "p1", taskKey: "rag", alias: "glm-5.3", actorPseudonym: "op", reason: "r", nowMs: 1 });
    const again = await store.set({ projectId: "p1", taskKey: "rag", alias: "glm-5.3", actorPseudonym: "op", reason: "r", nowMs: 2 });
    expect(again.changed).toBe(false);
    expect(await store.listAudit("p1")).toHaveLength(1);
  });

  it("deletes pins and records removal in the audit", async () => {
    const store = new D1TaskRouteStore(d1 as unknown as D1Database);
    await store.set({ projectId: "p1", taskKey: "rag", alias: "glm-5.3", actorPseudonym: "op", reason: "r", nowMs: 1 });
    const removed = await store.set({ projectId: "p1", taskKey: "rag", alias: null, actorPseudonym: "op", reason: "revert", nowMs: 2 });
    expect(removed).toEqual({ changed: true, oldAlias: "glm-5.3" });
    expect(await store.list("p1")).toEqual([]);
    const audit = await store.listAudit("p1");
    expect(audit[0]).toMatchObject({ taskKey: "rag", oldAlias: "glm-5.3", newAlias: null });
  });

  it("scopes everything to the project", async () => {
    const store = new D1TaskRouteStore(d1 as unknown as D1Database);
    await store.set({ projectId: "p1", taskKey: "rag", alias: "glm-5.3", actorPseudonym: "op", reason: "r", nowMs: 1 });
    expect(await store.list("p2")).toEqual([]);
    expect(await resolveTaskRoutes(d1 as unknown as D1Database, "p2")).toEqual({});
    expect(await resolveTaskRoutes(d1 as unknown as D1Database, "p1")).toEqual({ rag: "glm-5.3" });
  });
});

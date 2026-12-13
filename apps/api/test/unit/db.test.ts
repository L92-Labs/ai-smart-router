import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { D1Stores } from "../../src/db/repositories";
import { FakeD1 } from "../fakes";
import { seedKey, seedProject } from "../helpers";

const MIGRATION = readFileSync(
  new URL("../../../../migrations/0001_stage1_init.sql", import.meta.url),
  "utf8",
);

describe("stage 1 D1 migration", () => {
  it("constrains projects.status to the application's domain", () => {
    expect(MIGRATION).toMatch(/CHECK \(status IN \('active', 'disabled'\)\)/);
  });

  it("constrains api_keys.role and api_keys.status to the application's domain", () => {
    expect(MIGRATION).toMatch(/CHECK \(role IN \('inference', 'feedback', 'admin'\)\)/);
    expect(MIGRATION).toMatch(/CHECK \(status IN \('active', 'revoked'\)\)/);
  });

  it("constrains project_usage counters and day keys", () => {
    expect(MIGRATION).toMatch(/CHECK \(requests >= 0\)/);
    expect(MIGRATION).toMatch(/CHECK \(length\(day\) = 10\)/);
  });
});

describe("api key repository", () => {
  it("selects api_keys.created_at and maps it onto the key row", async () => {
    const d1 = new FakeD1();
    await seedProject(d1, { id: "p-created" });
    const full = await seedKey(d1, "p-created");
    const prefix = full.split("_")[1];

    const stores = new D1Stores(d1 as unknown as D1Database);
    const found = await stores.keys.findByKeyPrefix(prefix);

    expect(found).not.toBeNull();
    expect(found?.key.created_at).toBe(1_700_000_000_000);
    // Regression guard: the SELECT must actually ask for k.created_at.
    expect(d1.statements.some((sql) => /SELECT[\s\S]*k\.created_at[\s\S]*FROM api_keys/i.test(sql))).toBe(
      true,
    );
  });
});

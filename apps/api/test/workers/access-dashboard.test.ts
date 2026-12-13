import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { DashboardApi } from "../../src/index";

function statements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

const stage1 = __STAGE1_MIGRATION_SQL__;
const stage3 = __STAGE3_MIGRATION_SQL__;
const accessMigration = __ACCESS_MIGRATION_SQL__;

function accessHeaders(projectId?: string): Headers {
  const headers = new Headers({
    "x-asr-access-email": "operator@example.test",
    "x-asr-access-name": "Example Operator",
    "x-asr-access-user-uuid": "access-user-test-1",
  });
  if (projectId !== undefined) headers.set("x-asr-access-project", projectId);
  return headers;
}

async function serviceFetch(path: string, headers: Headers): Promise<Response> {
  const ctx = createExecutionContext();
  const service = new DashboardApi(ctx, env);
  const response = await service.fetch(new Request(`https://dashboard-api.internal${path}`, { headers }));
  await waitOnExecutionContext(ctx);
  return response;
}

describe("Access dashboard service binding", () => {
  beforeAll(async () => {
    await env.DB.batch(statements(stage1).map((sql) => env.DB.prepare(sql)));
    await env.DB.batch(statements(stage3).map((sql) => env.DB.prepare(sql)));
    await env.DB.prepare(
      `INSERT INTO projects
       (id, name, environment, status, default_mode, allowed_models, daily_request_limit, created_at)
       VALUES ('demo', 'Demo', 'dev', 'active', 'auto:balance', '[]', 0, 1700000000000)`,
    ).run();
    await env.DB.batch(statements(accessMigration).map((sql) => env.DB.prepare(sql)));
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO organizations (id, slug, name, created_at)
        VALUES ('org_example', 'example-org', 'Example Organization', 1700000000000)`),
      env.DB.prepare(`INSERT INTO users (id, email, name, created_at)
        VALUES ('usr_example', 'operator@example.test', 'Example Operator', 1700000000000)`),
      env.DB.prepare(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at)
        VALUES ('org_example', 'usr_example', 'owner', 1700000000000)`),
      env.DB.prepare("UPDATE projects SET organization_id = 'org_example' WHERE id = 'demo'"),
    ]);
    await env.DB.batch(statements(__PROJECT_DEFAULT_POOL_SQL__).map((sql) => env.DB.prepare(sql)));
  });

  it("returns the verified user, organizations, and projects without a bearer key", async () => {
    const response = await serviceFetch("/session", accessHeaders());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json<{
      user: { email: string };
      organizations: Array<{ slug: string; role: string; projects: Array<{ id: string }> }>;
    }>();
    expect(body.user.email).toBe("operator@example.test");
    expect(body.organizations[0]).toMatchObject({ slug: "example-org", role: "owner" });
    expect(body.organizations[0].projects).toContainEqual(expect.objectContaining({ id: "demo" }));
  });

  it("proxies an authorized admin read and hides the synthetic Access actor key", async () => {
    const response = await serviceFetch("/v1/admin/keys", accessHeaders("demo"));
    expect(response.status).toBe(200);
    const body = await response.json<{ keys: unknown[] }>();
    expect(body.keys).toEqual([]);
    const actor = await env.DB.prepare("SELECT id FROM api_keys WHERE id = 'access:usr_example:demo'").first();
    expect(actor).not.toBeNull();
  });

  it("rejects missing identity and cross-project access", async () => {
    expect((await serviceFetch("/session", new Headers())).status).toBe(401);
    expect((await serviceFetch("/v1/admin/keys", accessHeaders("other"))).status).toBe(403);
  });
});

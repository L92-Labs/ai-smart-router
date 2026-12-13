/**
 * GET /v1/models — catalog listing scoped to the authenticated
 * project's allowlist. Applications see stable router aliases, never
 * provider identifiers or credentials.
 */
import { Hono } from "hono";
import { authMiddleware, forbiddenHeadersMiddleware } from "../../auth/middleware";
import { staticCatalog } from "../../catalog/catalog";
import { MODEL_POOLS } from "../../catalog/pools";
import { RouterError } from "../../errors";
import { storesFor } from "../../db/repositories";
import type { AppContext } from "../../middleware";
import { safeWaitUntil } from "../../middleware";
import { requestId } from "../../logger";
import { resolvePolicy } from "../../policy/loader";
import { routerHeaders } from "./headers";

export const models = new Hono<AppContext>();

models.use("*", forbiddenHeadersMiddleware());
models.use("*", authMiddleware());

models.get("/", async (c) => {
  const auth = c.get("auth");
  if (auth === undefined) {
    throw new RouterError("router_internal_error", "authentication context missing");
  }
  // The listing reports the project's resolved policy version
  // (ADR-0008 supersessions).
  const resolved = await resolvePolicy({
    kv: c.env.CACHE,
    policies: storesFor(c.env).policies,
    projectId: auth.project.id,
  });
  if (resolved.snapshotWrite !== undefined) {
    safeWaitUntil(c, resolved.snapshotWrite);
  }
  const allowlist = new Set(auth.project.allowedModels);
  const created = Math.floor(staticCatalog.releasedAtMs / 1000);
  const data = staticCatalog
    .enabledEntries()
    .filter((entry) => allowlist.has(entry.alias))
    .map((entry) => ({
      id: entry.alias,
      object: "model",
      created,
      owned_by: "ai-smart-router",
    }));

  return c.json(
    { object: "list", data, pools: Object.entries(MODEL_POOLS).map(([id, pool]) => ({
      id, label: pool.label, models: pool.aliases.filter((alias) => allowlist.has(alias)),
      baseline: allowlist.has(pool.baseline) ? pool.baseline : null,
    })) },
    200,
    routerHeaders(requestId(c), {
      modelAlias: "*",
      reason: "catalog_list",
      policyVersion: resolved.policy.version,
      cacheStatus: "disabled",
    }),
  );
});

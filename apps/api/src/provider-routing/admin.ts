import { Hono, type Context } from "hono";
import { authMiddleware, forbiddenHeadersMiddleware } from "../auth/middleware";
import { RouterError } from "../errors";
import { logger } from "../logger";
import type { AppContext } from "../middleware";
import { safeWaitUntil } from "../middleware";
import { canonicalJson, pseudonymHex16, sha256Hex } from "../util/canonical";
import { isApplicationJson, readJsonBody } from "../util/body";
import { D1ProviderRoutingStore } from "./store";
import { parseProviderRoutingConfig } from "./types";
import { providerRoutingSnapshotKey } from "./loader";

export const providerRoutingAdmin = new Hono<AppContext>();
providerRoutingAdmin.use("*", forbiddenHeadersMiddleware());
providerRoutingAdmin.use("*", authMiddleware(["admin"]));

type Ctx = Context<AppContext>;
const BODY_MAX_BYTES = 8_192;

async function bodyObject(c: Ctx): Promise<Record<string, unknown>> {
  if (!isApplicationJson(c.req.header("content-type") ?? "")) {
    throw new RouterError("router_validation_failed", "content-type must be application/json");
  }
  const body = await readJsonBody(c.req.raw, BODY_MAX_BYTES);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RouterError("router_validation_failed", "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

providerRoutingAdmin.get("/", async (c) => {
  const auth = c.get("auth");
  if (auth === undefined) throw new RouterError("router_internal_error", "authentication context missing");
  const store = new D1ProviderRoutingStore(c.env.DB);
  const [current, audit] = await Promise.all([
    store.get(auth.project.id),
    store.listAudit(auth.project.id),
  ]);
  return c.json({ ...current, audit });
});

providerRoutingAdmin.post("/", async (c) => {
  const auth = c.get("auth");
  if (auth === undefined) throw new RouterError("router_internal_error", "authentication context missing");
  const body = await bodyObject(c);
  const { reason, ...rawConfig } = body;
  if (typeof reason !== "string" || reason.length < 1 || reason.length > 280) {
    throw new RouterError("router_validation_failed", "reason must be a string of 1..280 characters");
  }
  const config = parseProviderRoutingConfig(rawConfig);
  if (config === null) {
    throw new RouterError("router_validation_failed", "provider routing config failed strict validation");
  }
  const store = new D1ProviderRoutingStore(c.env.DB);
  const before = await store.get(auth.project.id);
  const now = Date.now();
  await store.update(
    auth.project.id,
    config,
    { keyId: auth.keyId, pseudonym: auth.actorPseudonym ?? await pseudonymHex16(auth.keyId) },
    {
      id: crypto.randomUUID(),
      beforeHash: await sha256Hex(canonicalJson(before.config)),
      afterHash: await sha256Hex(canonicalJson(config)),
      reason,
      createdAt: now,
    },
  );
  safeWaitUntil(c, c.env.CACHE.delete(providerRoutingSnapshotKey(auth.project.id)));
  logger.info(c, "provider_routing_updated", {
    project: auth.project.pseudonym,
    mode: config.mode,
  });
  return c.json({ ok: true, config, updatedAt: now });
});

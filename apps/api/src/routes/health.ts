/**
 * Liveness and readiness probes.
 *
 * `GET /healthz` — liveness: always 200 when the Worker is executing.
 * `GET /readyz`  — readiness: 200 only when all bindings (KV, R2, D1)
 *                  answer a trivial round-trip; otherwise 503 with the
 *                  failing probe surfaced as detail.
 */
import { Hono } from "hono";
import type { AppContext } from "../middleware";
import { logger } from "../logger";

export const health = new Hono<AppContext>();

interface Probe {
  name: string;
  ok: boolean;
  error?: string;
}

async function probeKv(env: { CACHE: KVNamespace }): Promise<Probe> {
  try {
    // Existence-agnostic touch; only fails if the binding is unreachable.
    await env.CACHE.get("__readyz__");
    return { name: "kv", ok: true };
  } catch (e) {
    return {
      name: "kv",
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function probeR2(env: { DATA: R2Bucket }): Promise<Probe> {
  try {
    // head() returns null for missing keys without throwing; a throw
    // means the binding itself is misconfigured or R2 is unreachable.
    await env.DATA.head("__readyz__");
    return { name: "r2", ok: true };
  } catch (e) {
    return {
      name: "r2",
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function probeD1(env: { DB: D1Database }): Promise<Probe> {
  try {
    // D1 is the canonical control-plane store; the router cannot serve
    // authenticated traffic without it.
    await env.DB.prepare("SELECT 1 AS ok").first();
    return { name: "d1", ok: true };
  } catch (e) {
    return {
      name: "d1",
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

health.get("/healthz", (c) => {
  // Liveness: if we are executing, we are alive.
  return c.json({ ok: true, ts: Date.now() });
});

health.get("/readyz", async (c) => {
  const probes = [await probeKv(c.env), await probeR2(c.env), await probeD1(c.env)];
  const ready = probes.every((p) => p.ok);
  logger.info(c, "readiness", { ready, probes });
  return c.json({ ok: ready, ts: Date.now(), probes }, ready ? 200 : 503);
});

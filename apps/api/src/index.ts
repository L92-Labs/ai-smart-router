/**
 * ai-smart-router API — Cloudflare Worker entrypoint.
 *
 * Wires middleware (request id, access log, CORS, error handler) and
 * mounts small single-responsibility route modules. Storage bindings
 * (KV/R2/D1) are health-probed via /readyz; there are no public
 * storage routes — every read/write is authenticated /v1 traffic or an
 * internal binding call.
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import { ROUTER_HEADERS } from "@ai-smart-router/shared";
import { loadConfig, type AppEnv } from "./config";
import { errorHandler, isV1Path, routerEnvelope } from "./errors";
import { logger, requestId } from "./logger";
import {
  accessLogMiddleware,
  requestIdMiddleware,
  type AppContext,
} from "./middleware";
import { health } from "./routes/health";
import { root } from "./routes/root";
import { admin } from "./admin/routes";
import { adaptiveAdmin } from "./adaptive/admin";
import { chat } from "./routes/v1/chat";
import { feedback } from "./routes/v1/feedback";
import { models } from "./routes/v1/models";
import { handleResponses } from "./routes/v1/responses";
import { handleShadowQueue } from "./shadow/consumer";
import { runShadowRetention } from "./shadow/retention";
import { runGuardrailSweep } from "./experiments/sweep";
import {
  runAdaptiveDriftSweep,
  runAdaptiveRetention,
  triggerScheduledAdaptiveRuns,
} from "./adaptive/drift";
import { runActivityRetention } from "./activity/store";
import { syncCatalogStatus } from "./catalog/sync";
import { providerRoutingAdmin } from "./provider-routing/admin";
import { WorkerEntrypoint } from "cloudflare:workers";
import { D1AccessMembershipStore } from "./auth/access";
import {
  ACCESS_PROJECT_HEADER,
  accessIdentityFromHeaders,
  stripAccessHeaders,
} from "./dashboard/identity";

const app = new Hono<AppContext>();

app.onError(errorHandler);

app.notFound((c) => {
  logger.info(c, "not_found", { method: c.req.method, path: c.req.path });
  if (isV1Path(c.req.path)) {
    c.header(ROUTER_HEADERS.requestId, requestId(c));
    return c.json(routerEnvelope("router_not_found", "unknown endpoint", requestId(c)), 404);
  }
  return c.json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
});

app.use("*", requestIdMiddleware());
app.use("*", accessLogMiddleware());

// Origins are explicit per Wrangler environment. Production defaults to
// none; configure the deployed frontend origin before enabling browser
// access. This inline declaration is intentional so the default policy
// is auditable in one place.
app.use(
  "*",
  cors({
    origin: (origin, c) => {
      // The cors() helper types its callback context loosely; the env
      // binding is our AppEnv by construction (mounted on this app).
      const allowed = loadConfig(c.env as AppEnv).corsOrigins;
      return allowed.has(origin) ? origin : "";
    },
    allowMethods: ["GET", "POST", "OPTIONS"],
  }),
);

app.route("/", root);
app.route("/", health);
app.route("/v1/chat", chat);
app.route("/v1/models", models);
app.post("/v1/responses", (c) => handleResponses(c, (request) => {
  try {
    return Promise.resolve(app.fetch(request, c.env, c.executionCtx));
  } catch {
    // Hono's app.request test/runtime helper has no ExecutionContext.
    return Promise.resolve(app.fetch(request, c.env));
  }
}));
app.route("/v1/router/feedback", feedback);
app.route("/v1/admin", admin);
app.route("/v1/admin/adaptive", adaptiveAdmin);
app.route("/v1/admin/provider-routing", providerRoutingAdmin);

const worker = {
  fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  queue(batch: MessageBatch<unknown>, env: AppEnv): Promise<void> {
    return handleShadowQueue(batch, env);
  },
  scheduled(_controller: ScheduledController, env: AppEnv, ctx: ExecutionContext): void {
    ctx.waitUntil(syncCatalogStatus(env).then((snapshot) => {
      console.log(JSON.stringify({
        level: "info",
        ts: Date.now(),
        message: "catalog_status_synced",
        entries: snapshot.entries.length,
        unavailable: snapshot.entries.filter((entry) => !entry.available).length,
        drifted: snapshot.entries.filter((entry) => entry.pricingChanged || entry.limitsReduced).length,
      }));
    }).catch(() => {
      console.log(JSON.stringify({ level: "error", ts: Date.now(), message: "catalog_status_sync_failed" }));
    }));
    ctx.waitUntil(runActivityRetention(env.DB).then((deleted) => {
      if (deleted > 0) {
        console.log(JSON.stringify({ level: "info", ts: Date.now(), message: "activity_retention", deleted }));
      }
    }).catch(() => {
      console.log(JSON.stringify({ level: "error", ts: Date.now(), message: "activity_retention_failed" }));
    }));
    // Stage-3 retention cleanup (shadow captures/abandoned claims).
    ctx.waitUntil(runShadowRetention(env).then(() => undefined).catch(() => {
      console.log(JSON.stringify({
        level: "error",
        ts: Date.now(),
        message: "shadow_retention_failed",
      }));
    }));
    // Stage-4 guardrail sweep: automated, audited experiment stops
    // (ADR-0010 D5). Failures are metadata-only and never affect the
    // retention work above.
    ctx.waitUntil(runGuardrailSweep(env).then((result) => {
      if (result.stopped > 0 || result.failed > 0) {
        console.log(JSON.stringify({
          level: result.failed > 0 ? "warn" : "info",
          ts: Date.now(),
          message: "guardrail_sweep",
          evaluated: result.evaluated,
          stopped: result.stopped,
          failed: result.failed,
        }));
      }
    }).catch(() => {
      console.log(JSON.stringify({
        level: "error",
        ts: Date.now(),
        message: "guardrail_sweep_failed",
      }));
    }));
    // Stage-5 scheduled maintenance (ADR-0011 D9): idempotent daily
    // training triggers, drift sweep with atomic reversion, and
    // observation retention. Failures are metadata-only.
    ctx.waitUntil(triggerScheduledAdaptiveRuns(env).then((result) => {
      if (result.triggered > 0 || result.failed > 0) {
        console.log(JSON.stringify({
          level: result.failed > 0 ? "warn" : "info",
          ts: Date.now(),
          message: "adaptive_runs_triggered",
          triggered: result.triggered,
          failed: result.failed,
        }));
      }
    }).catch(() => {
      console.log(JSON.stringify({
        level: "error",
        ts: Date.now(),
        message: "adaptive_runs_trigger_failed",
      }));
    }));
    ctx.waitUntil(runAdaptiveDriftSweep(env).then((result) => {
      if (result.reverted > 0 || result.failed > 0) {
        console.log(JSON.stringify({
          level: result.failed > 0 ? "warn" : "info",
          ts: Date.now(),
          message: "adaptive_drift_sweep",
          evaluated: result.evaluated,
          reverted: result.reverted,
          failed: result.failed,
        }));
      }
    }).catch(() => {
      console.log(JSON.stringify({
        level: "error",
        ts: Date.now(),
        message: "adaptive_drift_sweep_failed",
      }));
    }));
    ctx.waitUntil(runAdaptiveRetention(env).then((result) => {
      if (result.failed) {
        console.log(JSON.stringify({
          level: "error",
          ts: Date.now(),
          message: "adaptive_retention_failed",
        }));
      }
    }));
  },
} satisfies ExportedHandler<AppEnv, unknown>;

export default worker;
export { app };
export type { AppEnv };

function dashboardJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Private named service-binding entrypoint for the Access-protected dashboard.
 * It is not addressable from the public API hostname. The web Worker forwards
 * only identity returned by `ctx.access.getIdentity()`.
 */
export class DashboardApi extends WorkerEntrypoint<AppEnv> {
  async fetch(request: Request): Promise<Response> {
    const identity = accessIdentityFromHeaders(request.headers);
    if (identity === null) {
      return dashboardJson({ ok: false, error: { code: "access_identity_missing", message: "Cloudflare Access identity is required" } }, 401);
    }

    const url = new URL(request.url);
    const memberships = new D1AccessMembershipStore(this.env.DB);
    if (url.pathname === "/session" && request.method === "GET") {
      const session = await memberships.session(identity);
      if (session === null) {
        return dashboardJson({ ok: false, error: { code: "membership_required", message: "Your account has no active organization membership" } }, 403);
      }
      return dashboardJson(session);
    }

    const projectId = request.headers.get(ACCESS_PROJECT_HEADER)?.trim() ?? "";
    const auth = await memberships.authorize(identity, projectId);
    if (auth === null) {
      return dashboardJson({ ok: false, error: { code: "project_access_denied", message: "You do not have administrator access to this project" } }, 403);
    }

    const cleanRequest = new Request(request, { headers: stripAccessHeaders(request.headers) });
    const internalEnv = Object.assign(Object.create(this.env) as AppEnv, { ACCESS_AUTH: auth });
    return app.fetch(cleanRequest, internalEnv, this.ctx);
  }
}
// Stage-5 policy-learning Workflow (ADR-0011 D8): trains and materializes
// candidate runs only — it NEVER activates, publishes, or replaces
// traffic. Re-exported so the Wrangler `workflows` binding can reference
// the class by name from this entrypoint.
export { AdaptivePolicyWorkflow } from "./adaptive/workflow";

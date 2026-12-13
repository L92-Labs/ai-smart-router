/**
 * Composable middleware factories shared across route modules.
 * Kept tiny and dependency-free.
 */
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "./config";
import type { AuthSuccess } from "./auth/service";
import { logger, REQUEST_ID_VAR } from "./logger";

/** Request-wide monotonic budget anchor shared with provider routing. */
export const REQUEST_STARTED_AT_VAR = "requestStartedAtMs" as const;

/** Common Hono context shape used by the app and all sub-routers. */
export type AppContext = {
  Bindings: AppEnv;
  Variables: {
    [REQUEST_ID_VAR]: string;
    [REQUEST_STARTED_AT_VAR]: number;
    auth?: AuthSuccess;
  };
};

/** Inbound request ids: printable, bounded, no header-breaking chars. */
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Attaches a per-request id to the Hono context so the logger and
 * downstream handlers can correlate log lines with a single request.
 * A caller-supplied `x-request-id` is honored only when it matches a
 * strict length/charset bound (`[A-Za-z0-9_-]{1,64}`); anything else —
 * oversized, non-printable, or header-splitting — is replaced with a
 * fresh UUID rather than echoed into logs and response headers.
 */
export const requestIdMiddleware = (): MiddlewareHandler<AppContext> => {
  return async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const id = incoming !== undefined && REQUEST_ID_RE.test(incoming) ? incoming : crypto.randomUUID();
    c.set(REQUEST_ID_VAR, id);
    await next();
  };
};

/**
 * Emits one structured log line per request with method, path, status,
 * and duration in milliseconds. Runs after downstream handlers so the
 * response status is populated.
 */
export const accessLogMiddleware = (): MiddlewareHandler<AppContext> => {
  return async (c, next) => {
    const startedAt = Date.now();
    c.set(REQUEST_STARTED_AT_VAR, startedAt);
    await next();
    logger.info(c, "request", {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Date.now() - startedAt,
    });
  };
};

/**
 * Run a promise in the background when an execution context exists
 * (Workers `waitUntil`); outside a real Worker (tests via `app.request`)
 * the promise is still observed so rejections never go unhandled.
 */
export function safeWaitUntil(c: Context<AppContext>, p: Promise<unknown>): void {
  const observed = Promise.resolve(p).catch(() => undefined);
  try {
    c.executionCtx.waitUntil(observed);
  } catch {
    // No execution context (unit tests); fire-and-forget is fine here.
  }
}

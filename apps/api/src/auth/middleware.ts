/**
 * Authentication and inbound-header hardening middleware for /v1 routes.
 *
 * `Authorization: Bearer asr_<prefix>_<secret>` resolves the project;
 * caller-supplied `cf-aig-*` / `x-router-*` headers are rejected before
 * anything else runs so upstream auth, cache, and routing controls can
 * never be spoofed (TRD §12).
 */
import type { MiddlewareHandler } from "hono";
import { storesFor } from "../db/repositories";
import { RouterError } from "../errors";
import type { AppContext } from "../middleware";
import { safeWaitUntil } from "../middleware";
import { FORBIDDEN_HEADER_PATTERNS } from "@ai-smart-router/shared";
import { DbProjectAuthenticator } from "./service";

/** Extract the bearer token, or null. */
function bearerToken(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  return match === null ? null : match[1];
}

/** Reject spoofed gateway/router control headers. */
export const forbiddenHeadersMiddleware = (): MiddlewareHandler<AppContext> => {
  return async (c, next) => {
    for (const [name] of c.req.raw.headers) {
      if (FORBIDDEN_HEADER_PATTERNS.some((re) => re.test(name))) {
        throw new RouterError(
          "router_forbidden_header",
          `caller header not allowed: ${name.toLowerCase()}`,
        );
      }
    }
    await next();
  };
};

/**
 * Require a valid project key. On success stores the resolved auth
 * context and updates `last_used_at` without blocking the response.
 */
export const authMiddleware =
  (roles: readonly string[] = ["inference", "admin"]): MiddlewareHandler<AppContext> =>
  async (c, next) => {
    const accessAuth = c.env.ACCESS_AUTH;
    if (accessAuth !== undefined) {
      if (!roles.includes(accessAuth.role)) {
        throw new RouterError("router_auth_invalid", "credential role is not allowed");
      }
      c.set("auth", accessAuth);
      await next();
      return;
    }
    const token = bearerToken(c.req.header("authorization"));
    const authenticator = new DbProjectAuthenticator(storesFor(c.env).keys);
    const result = await authenticator.authenticate(token ?? undefined);

    if (!result.ok) {
      throw new RouterError(result.code, authMessage(result.code));
    }
    if (!roles.includes(result.auth.role)) {
      throw new RouterError("router_policy_denied", "key role is not permitted for this endpoint");
    }

    c.set("auth", result.auth);
    safeWaitUntil(
      c,
      storesFor(c.env)
        .keys.touchKey(result.auth.keyId, Date.now())
        .catch(() => undefined),
    );
    await next();
  };

function authMessage(code: "router_auth_invalid" | "router_key_revoked" | "router_project_disabled"): string {
  switch (code) {
    case "router_key_revoked":
      return "API key is revoked";
    case "router_project_disabled":
      return "project is disabled";
    default:
      return "missing or invalid API key";
  }
}

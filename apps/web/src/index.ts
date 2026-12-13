/// <reference types="@cloudflare/workers-types" />

import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

interface WebEnv {
  ASSETS: Fetcher;
  API: Fetcher;
  CF_ACCESS_AUD: string;
  CF_ACCESS_TEAM_DOMAIN: string;
}

interface VerifiedAccessIdentity {
  email: string;
  name?: string;
  user_uuid?: string;
}

const INTERNAL_HEADERS = {
  email: "x-asr-access-email",
  name: "x-asr-access-name",
  uuid: "x-asr-access-user-uuid",
  project: "x-asr-access-project",
} as const;

function jsonError(code: string, message: string, status: number): Response {
  return Response.json(
    { ok: false, error: { code, message } },
    {
      status,
      headers: {
        "cache-control": "private, no-store",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

const accessJwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function remoteAccessJwks(issuer: string): ReturnType<typeof createRemoteJWKSet> {
  const cached = accessJwks.get(issuer);
  if (cached !== undefined) return cached;
  const created = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  accessJwks.set(issuer, created);
  return created;
}

export async function identityFromAccessJwt(
  token: string,
  env: Pick<WebEnv, "CF_ACCESS_AUD" | "CF_ACCESS_TEAM_DOMAIN">,
  key?: JWTVerifyGetKey,
): Promise<VerifiedAccessIdentity | null> {
  const issuer = env.CF_ACCESS_TEAM_DOMAIN.replace(/\/+$/, "");
  if (issuer.length === 0 || env.CF_ACCESS_AUD.length === 0) return null;
  try {
    const { payload } = await jwtVerify(token, key ?? remoteAccessJwks(issuer), {
      algorithms: ["RS256"],
      audience: env.CF_ACCESS_AUD,
      issuer,
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (email.length === 0 || !email.includes("@")) return null;
    const identity: VerifiedAccessIdentity = { email };
    if (typeof payload.name === "string" && payload.name.trim().length > 0) {
      identity.name = payload.name.trim();
    }
    const userUuid = typeof payload.user_uuid === "string" ? payload.user_uuid : payload.sub;
    if (typeof userUuid === "string" && userUuid.length > 0) identity.user_uuid = userUuid;
    return identity;
  } catch {
    return null;
  }
}

async function accessIdentity(
  request: Request,
  env: WebEnv,
  ctx: ExecutionContext,
): Promise<VerifiedAccessIdentity | null> {
  const identity = await ctx.access?.getIdentity();
  const email = identity?.email?.trim().toLowerCase();
  if (email !== undefined && email.length > 0 && email.includes("@")) {
    return { ...identity, email };
  }
  const token = request.headers.get("cf-access-jwt-assertion");
  return token === null ? null : identityFromAccessJwt(token, env);
}

/**
 * Same-origin dashboard routes forwarded to the private API binding. The
 * Playground uses `chat/completions` and `models`; the API authorizes them
 * with the forwarded Access identity (owner/admin membership), so the
 * browser never holds a project key.
 */
function proxyTarget(pathname: string): { projectId: string; pathname: string } | null {
  const match = /^\/api\/projects\/([^/]+)\/(admin(?:\/.*)?|router\/feedback|chat\/completions|models)$/.exec(pathname);
  if (match === null) return null;
  const projectId = decodeURIComponent(match[1]);
  if (projectId.length < 1 || projectId.length > 128) return null;
  return { projectId, pathname: `/v1/${match[2]}` };
}

async function handleApi(
  request: Request,
  env: WebEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return jsonError("method_not_allowed", "Only GET and POST are supported", 405);
  }
  const identity = await accessIdentity(request, env, ctx);
  if (identity === null) {
    return jsonError("access_identity_missing", "Sign in through Cloudflare Access", 401);
  }

  const incoming = new URL(request.url);
  const target = incoming.pathname === "/api/session"
    ? { projectId: null, pathname: "/session" }
    : proxyTarget(incoming.pathname);
  if (target === null) return jsonError("not_found", "Unknown dashboard endpoint", 404);

  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.delete("cookie");
  headers.delete("cf-access-jwt-assertion");
  headers.set(INTERNAL_HEADERS.email, identity.email ?? "");
  if (identity.name !== undefined) headers.set(INTERNAL_HEADERS.name, identity.name);
  if (identity.user_uuid !== undefined) headers.set(INTERNAL_HEADERS.uuid, identity.user_uuid);
  if (target.projectId !== null) headers.set(INTERNAL_HEADERS.project, target.projectId);

  const upstreamUrl = new URL(`https://dashboard-api.internal${target.pathname}`);
  upstreamUrl.search = incoming.search;
  const upstream = new Request(upstreamUrl, {
    method: request.method,
    headers,
    body: request.method === "POST" ? request.body : null,
    redirect: "manual",
  });
  const response = await env.API.fetch(upstream);
  const responseHeaders = new Headers(response.headers);
  responseHeaders.set("cache-control", "private, no-store");
  responseHeaders.set("x-content-type-options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}

export default {
  fetch(request: Request, env: WebEnv, ctx: ExecutionContext): Response | Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return Response.redirect(new URL("/projects/demo/", url), 302);
    }
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<WebEnv>;

export { accessIdentity, handleApi, proxyTarget };

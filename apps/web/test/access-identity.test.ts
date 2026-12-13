import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleApi, identityFromAccessJwt } from "../src/index";

const env = {
  CF_ACCESS_AUD: "test-access-audience",
  CF_ACCESS_TEAM_DOMAIN: "https://test.cloudflareaccess.com",
};

async function signedAccessToken(overrides: { audience?: string; issuer?: string } = {}) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "access-test-key";
  const token = await new SignJWT({
    email: "Operator@Example.com",
    name: "Operator",
    user_uuid: "access-user-1",
  })
    .setProtectedHeader({ alg: "RS256", kid: publicJwk.kid })
    .setIssuer(overrides.issuer ?? env.CF_ACCESS_TEAM_DOMAIN)
    .setAudience(overrides.audience ?? env.CF_ACCESS_AUD)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return { token, publicJwk, key: createLocalJWKSet({ keys: [publicJwk] }) };
}

describe("Cloudflare Access JWT identity fallback", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("accepts a valid signed Access token and normalizes its identity", async () => {
    const { token, key } = await signedAccessToken();
    await expect(identityFromAccessJwt(token, env, key)).resolves.toEqual({
      email: "operator@example.com",
      name: "Operator",
      user_uuid: "access-user-1",
    });
  });

  it("rejects a token when Access configuration is blank", async () => {
    const { token } = await signedAccessToken();
    await expect(identityFromAccessJwt(token, {
      CF_ACCESS_AUD: "",
      CF_ACCESS_TEAM_DOMAIN: "",
    })).resolves.toBeNull();
  });

  it("rejects tokens issued for another Access application", async () => {
    const { token, key } = await signedAccessToken({ audience: "wrong-audience" });
    await expect(identityFromAccessJwt(token, env, key)).resolves.toBeNull();
  });

  it("rejects tokens from another Access team", async () => {
    const { token, key } = await signedAccessToken({ issuer: "https://other.cloudflareaccess.com" });
    await expect(identityFromAccessJwt(token, env, key)).resolves.toBeNull();
  });

  it("opens a dashboard session when Static Assets omits ctx.access", async () => {
    const integrationEnv = {
      CF_ACCESS_AUD: "integration-audience",
      CF_ACCESS_TEAM_DOMAIN: "https://integration.cloudflareaccess.com",
    };
    const { token, publicJwk } = await signedAccessToken({
      audience: integrationEnv.CF_ACCESS_AUD,
      issuer: integrationEnv.CF_ACCESS_TEAM_DOMAIN,
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [publicJwk] })));

    let forwarded: Request | null = null;
    const response = await handleApi(
      new Request("https://router.example/api/session", {
        headers: { "cf-access-jwt-assertion": token },
      }),
      {
        ...integrationEnv,
        API: {
          fetch: async (request: Request) => {
            forwarded = request;
            return Response.json({ user: { email: "operator@example.com" }, organizations: [] });
          },
        },
        ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
      } as unknown as Parameters<typeof handleApi>[1],
      {} as ExecutionContext,
    );

    expect(response.status).toBe(200);
    expect(forwarded).not.toBeNull();
    expect((forwarded as Request | null)?.headers.get("x-asr-access-email")).toBe("operator@example.com");
    expect((forwarded as Request | null)?.headers.has("cf-access-jwt-assertion")).toBe(false);
  });
});

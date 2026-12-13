/**
 * Project-key authentication. Resolves project identity solely from the
 * presented bearer key (never request metadata), verifies the salted
 * hash in constant time, and returns a stable failure code for every
 * rejection path (TRD §5, PRD §11 project isolation).
 */
import type { ProjectKeyStore, ProjectRecord } from "../db/repositories";
import { constantTimeEqualHex, hashKeySecret, parseProjectKey } from "./keys";

export type AuthFailureCode =
  | "router_auth_invalid"
  | "router_key_revoked"
  | "router_project_disabled";

export interface AuthSuccess {
  project: ProjectRecord;
  keyId: string;
  role: string;
  /** Human Access actor when authorization came through the dashboard binding. */
  actorPseudonym?: string;
}

export type AuthResult =
  | { ok: true; auth: AuthSuccess }
  | { ok: false; code: AuthFailureCode };

export interface ProjectAuthenticator {
  authenticate(rawToken: string | undefined): Promise<AuthResult>;
}

/**
 * D1-backed authenticator. Dependencies (key store, hashing) are
 * injected so tests verify behavior against fakes.
 */
export class DbProjectAuthenticator implements ProjectAuthenticator {
  constructor(
    private readonly keys: ProjectKeyStore,
    private readonly now: () => number = Date.now,
  ) {}

  async authenticate(rawToken: string | undefined): Promise<AuthResult> {
    const parsed = parseProjectKey(rawToken);
    if (parsed === null) return { ok: false, code: "router_auth_invalid" };

    const found = await this.keys.findByKeyPrefix(parsed.prefix);
    if (found === null) return { ok: false, code: "router_auth_invalid" };

    const computed = await hashKeySecret(found.key.key_salt, parsed.secret);
    if (!constantTimeEqualHex(computed, found.key.key_hash)) {
      return { ok: false, code: "router_auth_invalid" };
    }

    if (found.key.status !== "active") return { ok: false, code: "router_key_revoked" };
    if (found.project.status !== "active") return { ok: false, code: "router_project_disabled" };

    return {
      ok: true,
      auth: { project: found.project, keyId: found.key.id, role: found.key.role },
    };
  }
}

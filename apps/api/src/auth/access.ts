import type { ProjectRecord } from "../db/repositories";
import { parseModelPool } from "../db/repositories";
import { parseShadowProjectConfig } from "../shadow/types";
import type { AuthSuccess } from "./service";

export interface AccessIdentity {
  email: string;
  name?: string;
  userUuid?: string;
}

export interface AccessOrganization {
  id: string;
  slug: string;
  name: string;
  role: "owner" | "admin" | "member" | "viewer";
  projects: Array<{ id: string; name: string; environment: string; status: string }>;
}

export interface AccessSession {
  user: { id: string; email: string; name: string | null };
  organizations: AccessOrganization[];
}

export interface AccessMembershipStore {
  session(identity: AccessIdentity): Promise<AccessSession | null>;
  authorize(identity: AccessIdentity, projectId: string): Promise<AuthSuccess | null>;
}

function normalizedEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || !email.includes("@")) return null;
  return email;
}

function projectFromRow(row: Record<string, unknown>): ProjectRecord {
  let allowedModels: string[] = [];
  try {
    const parsed: unknown = JSON.parse(typeof row.allowed_models === "string" ? row.allowed_models : "[]");
    if (Array.isArray(parsed)) allowedModels = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    allowedModels = [];
  }
  return {
    id: String(row.project_id),
    name: String(row.project_name),
    environment: String(row.environment),
    status: String(row.project_status),
    defaultMode: String(row.default_mode),
    defaultPool: parseModelPool(row.default_pool),
    allowedModels,
    dailyRequestLimit: Number(row.daily_request_limit),
    pseudonym: `prj_${String(row.project_pseudonym)}`,
    shadow: parseShadowProjectConfig(row),
  };
}

async function sha256Hex16(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest).subarray(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function identityMatches(row: Record<string, unknown>, identity: AccessIdentity): boolean {
  const boundUuid = row.access_user_uuid;
  return identity.userUuid === undefined || boundUuid === null || boundUuid === identity.userUuid;
}

export class D1AccessMembershipStore implements AccessMembershipStore {
  constructor(private readonly db: D1Database, private readonly now: () => number = Date.now) {}

  private async touchIdentity(
    userId: string,
    identity: AccessIdentity,
    currentUuid: unknown,
  ): Promise<void> {
    await this.db.prepare(
      `UPDATE users
       SET access_user_uuid = COALESCE(access_user_uuid, ?1),
           name = COALESCE(?2, name),
           last_login_at = ?3
       WHERE id = ?4 AND (access_user_uuid IS NULL OR access_user_uuid = ?1 OR ?1 IS NULL)`,
    ).bind(identity.userUuid ?? null, identity.name ?? null, this.now(), userId).run();
    if (identity.userUuid !== undefined && currentUuid !== null && currentUuid !== identity.userUuid) {
      throw new Error("access identity UUID mismatch");
    }
  }

  async session(identity: AccessIdentity): Promise<AccessSession | null> {
    const email = normalizedEmail(identity.email);
    if (email === null) return null;
    const result = await this.db.prepare(
      `SELECT u.id AS user_id, u.email, u.name AS user_name, u.access_user_uuid,
              o.id AS organization_id, o.slug AS organization_slug, o.name AS organization_name,
              m.role, p.id AS project_id, p.name AS project_name,
              p.environment, p.status AS project_status
       FROM users u
       JOIN organization_memberships m ON m.user_id = u.id AND m.status = 'active'
       JOIN organizations o ON o.id = m.organization_id AND o.status = 'active'
       LEFT JOIN projects p ON p.organization_id = o.id
       WHERE u.email = ?1 AND u.status = 'active'
       ORDER BY o.name, p.name`,
    ).bind(email).all<Record<string, unknown>>();
    const rows = result.results;
    const first = rows[0];
    if (first === undefined || !identityMatches(first, identity)) return null;
    await this.touchIdentity(String(first.user_id), identity, first.access_user_uuid);

    const organizations = new Map<string, AccessOrganization>();
    for (const row of rows) {
      const organizationId = typeof row.organization_id === "string" ? row.organization_id : "";
      let organization = organizations.get(organizationId);
      if (organization === undefined) {
        organization = {
          id: organizationId,
          slug: String(row.organization_slug),
          name: String(row.organization_name),
          role: String(row.role) as AccessOrganization["role"],
          projects: [],
        };
        organizations.set(organizationId, organization);
      }
      if (typeof row.project_id === "string") {
        organization.projects.push({
          id: row.project_id,
          name: String(row.project_name),
          environment: String(row.environment),
          status: String(row.project_status),
        });
      }
    }
    return {
      user: {
        id: String(first.user_id),
        email: String(first.email),
        name: typeof first.user_name === "string" ? first.user_name : null,
      },
      organizations: [...organizations.values()],
    };
  }

  async authorize(identity: AccessIdentity, projectId: string): Promise<AuthSuccess | null> {
    const email = normalizedEmail(identity.email);
    if (email === null || projectId.length < 1 || projectId.length > 128) return null;
    const row = await this.db.prepare(
      `SELECT u.id AS user_id, u.access_user_uuid, m.role,
              p.id AS project_id, p.name AS project_name, p.environment,
              p.status AS project_status, p.default_mode, p.default_pool, p.allowed_models,
              p.daily_request_limit, p.shadow_enabled, p.shadow_target_alias,
              p.shadow_sample_bps, p.shadow_per_request_cap_microusd,
              p.shadow_daily_cap_microusd, p.shadow_capture_content,
              p.shadow_retention_days
       FROM users u
       JOIN organization_memberships m ON m.user_id = u.id AND m.status = 'active'
       JOIN organizations o ON o.id = m.organization_id AND o.status = 'active'
       JOIN projects p ON p.organization_id = o.id
       WHERE u.email = ?1 AND u.status = 'active' AND p.id = ?2
         AND m.role IN ('owner', 'admin')
       LIMIT 1`,
    ).bind(email, projectId).first<Record<string, unknown>>();
    if (row === null || !identityMatches(row, identity)) return null;

    const userId = String(row.user_id);
    await this.touchIdentity(userId, identity, row.access_user_uuid);
    const actorDigest = await sha256Hex16(`access:${userId}:${projectId}`);
    const projectPseudonym = await sha256Hex16(projectId);
    const keyId = `access:${userId}:${projectId}`;
    await this.db.prepare(
      `INSERT OR IGNORE INTO api_keys
       (id, prefix, key_salt, key_hash, project_id, role, status, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'admin', 'active', ?6)`,
    ).bind(
      keyId,
      `access-${actorDigest}`,
      actorDigest.padEnd(64, "0"),
      actorDigest.padStart(64, "0"),
      projectId,
      this.now(),
    ).run();

    row.project_pseudonym = projectPseudonym;
    return {
      project: projectFromRow(row),
      keyId,
      role: "admin",
      actorPseudonym: `usr_${await sha256Hex16(userId)}`,
    };
  }
}

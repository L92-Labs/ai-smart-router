/**
 * Named routing profiles — operator scenarios (ADR-0031).
 *
 * A profile combines a model pool with an ordered DIRECT provider-pool
 * preference: `["zai", "openai", "anthropic"]` means "try these direct
 * lanes in this order for every candidate; OpenRouter remains the
 * implicit fail-safe tail no matter what the profile says". Callers
 * select a profile with `router.profile: "<id>"`; the project may name
 * one profile as its default scenario for un-annotated traffic.
 *
 * Profiles are audited operator configuration; they narrow and order —
 * they never widen permissions (the allowlist and every hard filter
 * still run). At most one profile per project is the default.
 */
import type { ModelPool } from "@ai-smart-router/shared";

export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Lane ids a profile may reference. OpenRouter is implicit; listing it is allowed but redundant. */
export const PROFILE_LANES = ["zai", "openai", "anthropic", "mistral", "openrouter"] as const;
export type ProfileLane = (typeof PROFILE_LANES)[number];

export interface RoutingProfileRow {
  profileId: string;
  modelPool: ModelPool;
  /** Ordered direct-lane preference; validated 1..N unique lane ids. */
  providerPool: readonly ProfileLane[];
  isDefault: boolean;
  updatedAt: number;
  updatedBy: string;
}

export interface RoutingProfileAuditRow {
  actorPseudonym: string;
  profileId: string;
  beforeJson: string | null;
  afterJson: string | null;
  reason: string;
  createdAt: number;
}

export interface RoutingProfileStore {
  list(projectId: string): Promise<RoutingProfileRow[]>;
  get(projectId: string, profileId: string): Promise<RoutingProfileRow | null>;
  getDefaultProfileId(projectId: string): Promise<string | null>;
  listAudit(projectId: string, limit?: number): Promise<RoutingProfileAuditRow[]>;
  /** Upsert one profile; `isDefault` moves the project default. Audited. */
  set(input: {
    projectId: string;
    profileId: string;
    modelPool: ModelPool;
    providerPool: readonly ProfileLane[];
    isDefault: boolean;
    actorPseudonym: string;
    reason: string;
    nowMs: number;
  }): Promise<{ changed: boolean; before: string | null }>;
  /** Delete one profile; clears the project default if it pointed here. Audited. */
  delete(input: {
    projectId: string;
    profileId: string;
    actorPseudonym: string;
    reason: string;
    nowMs: number;
  }): Promise<boolean>;
}

export function isProfileId(value: unknown): value is string {
  return typeof value === "string" && PROFILE_ID_RE.test(value);
}

export function isModelPool(value: unknown): value is ModelPool {
  return value === "all" || (typeof value === "string" && ["glm", "openai", "anthropic", "mistral"].includes(value));
}

/** Validate an ordered provider pool: 1..4 unique known lanes. */
export function parseProviderPool(value: unknown): ProfileLane[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > PROFILE_LANES.length) return null;
  const seen = new Set<string>();
  const out: ProfileLane[] = [];
  for (const lane of value) {
    if (typeof lane !== "string" || !(PROFILE_LANES as readonly string[]).includes(lane)) return null;
    if (seen.has(lane)) return null;
    seen.add(lane);
    out.push(lane as ProfileLane);
  }
  return out;
}

export function serializeProfile(row: RoutingProfileRow): string {
  return JSON.stringify({
    modelPool: row.modelPool,
    providerPool: row.providerPool,
    isDefault: row.isDefault,
  });
}

/** Parse a stored row's provider_pool JSON; corrupt values degrade to null. */
export function parseProviderPoolJson(raw: unknown): ProfileLane[] | null {
  try {
    const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : "[]");
    return parseProviderPool(parsed);
  } catch {
    return null;
  }
}

function rowFromDb(row: Record<string, unknown>): RoutingProfileRow | null {
  const providerPool = parseProviderPoolJson(row.provider_pool);
  if (providerPool === null) return null;
  const modelPoolRaw = row.model_pool;
  const modelPool: ModelPool = isModelPool(modelPoolRaw) ? modelPoolRaw : "all";
  return {
    profileId: String(row.profile_id),
    modelPool,
    providerPool,
    isDefault: Number(row.is_default) === 1,
    updatedAt: Number(row.updated_at),
    updatedBy: String(row.updated_by),
  };
}

/** D1 is canonical; mutations and audit rows share transactions. */
export class D1RoutingProfileStore implements RoutingProfileStore {
  constructor(private readonly db: D1Database) {}

  async list(projectId: string): Promise<RoutingProfileRow[]> {
    const result = await this.db
      .prepare(
        `SELECT profile_id, model_pool, provider_pool, is_default, updated_at, updated_by
         FROM project_routing_profiles WHERE project_id = ?1 ORDER BY profile_id`,
      )
      .bind(projectId)
      .all<Record<string, unknown>>();
    return result.results
      .map(rowFromDb)
      .filter((row): row is RoutingProfileRow => row !== null);
  }

  async get(projectId: string, profileId: string): Promise<RoutingProfileRow | null> {
    const row = await this.db
      .prepare(
        `SELECT profile_id, model_pool, provider_pool, is_default, updated_at, updated_by
         FROM project_routing_profiles WHERE project_id = ?1 AND profile_id = ?2`,
      )
      .bind(projectId, profileId)
      .first<Record<string, unknown>>();
    return row === null ? null : rowFromDb(row);
  }

  async getDefaultProfileId(projectId: string): Promise<string | null> {
    const row = await this.db
      .prepare(`SELECT default_profile_id FROM projects WHERE id = ?1`)
      .bind(projectId)
      .first<Record<string, unknown>>();
    const value = row === null ? undefined : row.default_profile_id;
    return typeof value === "string" && isProfileId(value) ? value : null;
  }

  async listAudit(projectId: string, limit = 20): Promise<RoutingProfileAuditRow[]> {
    const result = await this.db
      .prepare(
        `SELECT actor_pseudonym, profile_id, before_json, after_json, reason, created_at
         FROM project_routing_profile_audit WHERE project_id = ?1
         ORDER BY created_at DESC, id DESC LIMIT ?2`,
      )
      .bind(projectId, limit)
      .all<Record<string, unknown>>();
    return result.results.map((row) => ({
      actorPseudonym: String(row.actor_pseudonym),
      profileId: String(row.profile_id),
      beforeJson: typeof row.before_json === "string" ? row.before_json : null,
      afterJson: typeof row.after_json === "string" ? row.after_json : null,
      reason: String(row.reason),
      createdAt: Number(row.created_at),
    }));
  }

  async set(input: {
    projectId: string;
    profileId: string;
    modelPool: ModelPool;
    providerPool: readonly ProfileLane[];
    isDefault: boolean;
    actorPseudonym: string;
    reason: string;
    nowMs: number;
  }): Promise<{ changed: boolean; before: string | null }> {
    const existing = await this.get(input.projectId, input.profileId);
    const before = existing === null ? null : serializeProfile(existing);
    const after: RoutingProfileRow = {
      profileId: input.profileId,
      modelPool: input.modelPool,
      providerPool: input.providerPool,
      isDefault: input.isDefault,
      updatedAt: input.nowMs,
      updatedBy: input.actorPseudonym,
    };
    if (existing !== null && existing.isDefault === input.isDefault &&
        existing.modelPool === input.modelPool &&
        JSON.stringify(existing.providerPool) === JSON.stringify(input.providerPool)) {
      return { changed: false, before };
    }
    const auditId = crypto.randomUUID();
    const statements = [
      this.db.prepare(
        `INSERT INTO project_routing_profile_audit
           (id, project_id, actor_pseudonym, profile_id, before_json, after_json, reason, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(
        auditId,
        input.projectId,
        input.actorPseudonym,
        input.profileId,
        before,
        serializeProfile(after),
        input.reason,
        input.nowMs,
      ),
      this.db.prepare(
        `INSERT INTO project_routing_profiles
           (project_id, profile_id, model_pool, provider_pool, is_default, updated_at, updated_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(project_id, profile_id) DO UPDATE SET
           model_pool = excluded.model_pool, provider_pool = excluded.provider_pool,
           is_default = excluded.is_default, updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      ).bind(
        input.projectId,
        input.profileId,
        input.modelPool,
        JSON.stringify(input.providerPool),
        input.isDefault ? 1 : 0,
        input.nowMs,
        input.actorPseudonym,
      ),
    ];
    if (input.isDefault) {
      // At most one default per project; also name it on the project row.
      statements.push(
        this.db.prepare(
          `UPDATE project_routing_profiles SET is_default = 0
           WHERE project_id = ?1 AND profile_id <> ?2`,
        ).bind(input.projectId, input.profileId),
        this.db.prepare(
          `UPDATE projects SET default_profile_id = ?2 WHERE id = ?1`,
        ).bind(input.projectId, input.profileId),
      );
    } else {
      // Any non-default write must not leave the project pointer aimed at
      // this profile — including stale pointers from older bugs
      // (Codex review P2, ADR-0031). The conditional UPDATE is a no-op
      // when the pointer aims elsewhere.
      statements.push(
        this.db.prepare(
          `UPDATE projects SET default_profile_id = NULL WHERE id = ?1 AND default_profile_id = ?2`,
        ).bind(input.projectId, input.profileId),
      );
    }
    await this.db.batch(statements);
    return { changed: true, before };
  }

  async delete(input: {
    projectId: string;
    profileId: string;
    actorPseudonym: string;
    reason: string;
    nowMs: number;
  }): Promise<boolean> {
    const existing = await this.get(input.projectId, input.profileId);
    if (existing === null) return false;
    const auditId = crypto.randomUUID();
    const statements = [
      this.db.prepare(
        `INSERT INTO project_routing_profile_audit
           (id, project_id, actor_pseudonym, profile_id, before_json, after_json, reason, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(
        auditId,
        input.projectId,
        input.actorPseudonym,
        input.profileId,
        serializeProfile(existing),
        null,
        input.reason,
        input.nowMs,
      ),
      this.db.prepare(
        `DELETE FROM project_routing_profiles WHERE project_id = ?1 AND profile_id = ?2`,
      ).bind(input.projectId, input.profileId),
    ];
    // Clear the pointer whenever it aims at the deleted profile —
    // including stale pointers whose row already lost its default flag.
    statements.push(
      this.db.prepare(
        `UPDATE projects SET default_profile_id = NULL WHERE id = ?1 AND default_profile_id = ?2`,
      ).bind(input.projectId, input.profileId),
    );
    await this.db.batch(statements);
    return true;
  }
}

export interface ResolvedRoutingProfile {
  id: string;
  modelPool: ModelPool;
  providerPool: readonly ProfileLane[];
}

/**
 * Built-in scenarios (ADR-0031). Compiled like DEFAULT_POLICY: every
 * project can use them by id without a D1 row, and a custom profile
 * with the same id shadows the built-in (delete the shadow to reveal
 * it again). OpenRouter is the implicit fail-safe tail of each.
 */
export interface BuiltInRoutingProfile {
  readonly id: string;
  readonly modelPool: ModelPool;
  readonly providerPool: readonly ProfileLane[];
  readonly description: string;
}

export const BUILTIN_ROUTING_PROFILES: readonly BuiltInRoutingProfile[] = [
  {
    id: "plan-first",
    modelPool: "glm",
    providerPool: ["zai", "openrouter"],
    description: "GLM-5.3 family on the Z.AI plan (max reasoning); OpenRouter fail-safe",
  },
  {
    id: "frontier",
    modelPool: "anthropic",
    providerPool: ["anthropic", "openrouter"],
    description: "Claude family on the direct Anthropic lane",
  },
  {
    id: "openai-value",
    modelPool: "openai",
    providerPool: ["openai", "openrouter"],
    description: "GPT family on the direct OpenAI lane",
  },
  {
    id: "all-lanes",
    modelPool: "all",
    providerPool: ["zai", "anthropic", "openai", "openrouter"],
    description: "Everything permitted: plan first, then Claude, then GPT",
  },
];

export function builtInProfileById(id: string): BuiltInRoutingProfile | null {
  return BUILTIN_ROUTING_PROFILES.find((profile) => profile.id === id) ?? null;
}

function resolvedFromBuiltIn(builtIn: BuiltInRoutingProfile): ResolvedRoutingProfile {
  return { id: builtIn.id, modelPool: builtIn.modelPool, providerPool: builtIn.providerPool };
}

/**
 * Resolve the effective profile for a request. Resolution order:
 * caller-selected id (custom D1 row first, then a built-in scenario;
 * unknown ids are reported so callers get a validation error, never
 * silent rerouting) → project default id (same order) → null = legacy
 * behavior. Any store failure degrades to null — routing never breaks
 * on config.
 */
export async function resolveRoutingProfile(input: {
  db: D1Database;
  projectId: string;
  callerProfile: string | undefined;
}): Promise<{ profile: ResolvedRoutingProfile | null; unknownCallerProfile: boolean }> {
  try {
    const store = new D1RoutingProfileStore(input.db);
    if (input.callerProfile !== undefined) {
      const caller = await store.get(input.projectId, input.callerProfile);
      if (caller !== null) {
        return {
          profile: {
            id: caller.profileId,
            modelPool: caller.modelPool,
            providerPool: caller.providerPool,
          },
          unknownCallerProfile: false,
        };
      }
      const builtIn = builtInProfileById(input.callerProfile);
      if (builtIn !== null) {
        return { profile: resolvedFromBuiltIn(builtIn), unknownCallerProfile: false };
      }
      return { profile: null, unknownCallerProfile: true };
    }
    const defaultId = await store.getDefaultProfileId(input.projectId);
    if (defaultId === null) return { profile: null, unknownCallerProfile: false };
    const row = await store.get(input.projectId, defaultId);
    if (row !== null) {
      // Defense in depth: a default pointer must reference a profile
      // that is still marked default (the store keeps both in sync).
      if (!row.isDefault) return { profile: null, unknownCallerProfile: false };
      return {
        profile: { id: row.profileId, modelPool: row.modelPool, providerPool: row.providerPool },
        unknownCallerProfile: false,
      };
    }
    const builtInDefault = builtInProfileById(defaultId);
    if (builtInDefault !== null) {
      return { profile: resolvedFromBuiltIn(builtInDefault), unknownCallerProfile: false };
    }
    return { profile: null, unknownCallerProfile: false };
  } catch {
    return { profile: null, unknownCallerProfile: false };
  }
}

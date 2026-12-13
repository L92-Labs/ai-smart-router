import { generateProjectKey } from "../auth/keys";

export type ApiKeyRole = "inference" | "feedback" | "admin";

export interface ApiKeyMeta {
  id: string;
  prefix: string;
  role: ApiKeyRole;
  status: "active" | "revoked";
  createdAt: number;
  lastUsedAt: number | null;
}

function row(value: Record<string, unknown>): ApiKeyMeta {
  return {
    id: String(value.id),
    prefix: String(value.prefix),
    role: String(value.role) as ApiKeyRole,
    status: String(value.status) as "active" | "revoked",
    createdAt: Number(value.created_at),
    lastUsedAt: value.last_used_at === null ? null : Number(value.last_used_at),
  };
}

export class D1ApiKeyAdminStore {
  constructor(private readonly db: D1Database) {}

  async list(projectId: string): Promise<ApiKeyMeta[]> {
    const result = await this.db.prepare(
      `SELECT id, prefix, role, status, created_at, last_used_at
       FROM api_keys WHERE project_id=?1 ORDER BY created_at DESC, id DESC LIMIT 100`,
    ).bind(projectId).all<Record<string, unknown>>();
    return result.results.filter((value) => !String(value.id).startsWith("access:")).map(row);
  }

  async create(input: { projectId: string; role: ApiKeyRole; actorKeyId: string; actorPseudonym: string; reason: string; nowMs: number }): Promise<{ key: string; meta: ApiKeyMeta }> {
    const generated = await generateProjectKey();
    const id = crypto.randomUUID();
    await this.db.batch([
      this.db.prepare(
        `INSERT INTO api_keys (id,prefix,key_salt,key_hash,project_id,role,status,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,'active',?7)`,
      ).bind(id, generated.prefix, generated.salt, generated.hash, input.projectId, input.role, input.nowMs),
      this.db.prepare(
        `INSERT INTO key_audit_events
         (id,project_id,actor_key_id,actor_pseudonym,action,target_key_id,target_prefix,target_role,reason,created_at)
         VALUES (?1,?2,?3,?4,'api_key_created',?5,?6,?7,?8,?9)`,
      ).bind(crypto.randomUUID(), input.projectId, input.actorKeyId, input.actorPseudonym, id, generated.prefix, input.role, input.reason, input.nowMs),
    ]);
    return { key: generated.full, meta: { id, prefix: generated.prefix, role: input.role, status: "active", createdAt: input.nowMs, lastUsedAt: null } };
  }

  async revoke(input: { projectId: string; keyId: string; actorKeyId: string; actorPseudonym: string; reason: string; nowMs: number }): Promise<boolean> {
    const target = await this.db.prepare(
      `SELECT id, prefix, role, status, created_at, last_used_at FROM api_keys
       WHERE project_id=?1 AND id=?2 LIMIT 1`,
    ).bind(input.projectId, input.keyId).first<Record<string, unknown>>();
    if (target === null || target.status !== "active") return false;
    const auditId = crypto.randomUUID();
    const results = await this.db.batch([
      this.db.prepare(
        `INSERT INTO key_audit_events
         (id,project_id,actor_key_id,actor_pseudonym,action,target_key_id,target_prefix,target_role,reason,created_at)
         SELECT ?1,?2,?3,?4,'api_key_revoked',?5,?6,?7,?8,?9
         WHERE EXISTS (SELECT 1 FROM api_keys WHERE project_id=?10 AND id=?11 AND status='active')`,
      ).bind(auditId, input.projectId, input.actorKeyId, input.actorPseudonym, input.keyId, String(target.prefix), String(target.role), input.reason, input.nowMs, input.projectId, input.keyId),
      this.db.prepare(
        `UPDATE api_keys SET status='revoked' WHERE project_id=?1 AND id=?2 AND status='active'
         AND EXISTS (SELECT 1 FROM key_audit_events WHERE id=?3)`,
      ).bind(input.projectId, input.keyId, auditId),
    ]);
    return Number(results[1]?.meta?.changes ?? 0) === 1;
  }
}

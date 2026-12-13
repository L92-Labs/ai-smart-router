import type { ModelPool } from "@ai-smart-router/shared";

export interface PoolDefaultAudit {
  actorPseudonym: string;
  oldPool: ModelPool;
  newPool: ModelPool;
  reason: string;
  createdAt: number;
}

/** D1 is canonical; update and immutable audit insert share one transaction. */
export class D1PoolDefaultStore {
  constructor(private readonly db: D1Database) {}

  async update(input: {
    projectId: string;
    pool: ModelPool;
    actorPseudonym: string;
    reason: string;
    nowMs: number;
  }): Promise<boolean> {
    const auditId = crypto.randomUUID();
    const result = await this.db.batch([
      this.db.prepare(
        `INSERT INTO project_pool_audit
           (id, project_id, actor_pseudonym, old_pool, new_pool, reason, created_at)
         SELECT ?1, id, ?2, default_pool, ?3, ?4, ?5 FROM projects
         WHERE id = ?6 AND default_pool <> ?3`,
      ).bind(auditId, input.actorPseudonym, input.pool, input.reason, input.nowMs, input.projectId),
      this.db.prepare(
        `UPDATE projects SET default_pool = ?1 WHERE id = ?2
         AND EXISTS (SELECT 1 FROM project_pool_audit WHERE id = ?3 AND project_id = ?2)`,
      ).bind(input.pool, input.projectId, auditId),
    ]);
    return Number(result[1]?.meta.changes ?? 0) === 1;
  }

  async listAudit(projectId: string, limit = 10): Promise<PoolDefaultAudit[]> {
    const result = await this.db.prepare(
      `SELECT actor_pseudonym, old_pool, new_pool, reason, created_at
       FROM project_pool_audit WHERE project_id = ?1
       ORDER BY created_at DESC, id DESC LIMIT ?2`,
    ).bind(projectId, limit).all<Record<string, unknown>>();
    return result.results.map((row) => ({
      actorPseudonym: String(row.actor_pseudonym),
      oldPool: String(row.old_pool) as ModelPool,
      newPool: String(row.new_pool) as ModelPool,
      reason: String(row.reason),
      createdAt: Number(row.created_at),
    }));
  }
}

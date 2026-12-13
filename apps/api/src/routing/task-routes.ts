/**
 * Operator task-route pins (ADR-0029).
 *
 * A pin maps a task family or fine subtype to a preferred catalog alias
 * for one project. Pins are audited operator configuration in D1; they
 * NEVER widen permissions — the routing engine re-runs every hard
 * filter (allowlist, risk ceiling, quality floor, context limits) and
 * an ineligible pin is silently ignored in favor of the scored plan.
 * Prompt content is never stored: keys are taxonomy identifiers only.
 */
import { TASK_SUBTYPES } from "./features";
import { TASK_CLASSES } from "./policy";

export interface TaskRouteRow {
  taskKey: string;
  alias: string;
  updatedAt: number;
  updatedBy: string;
}

export interface TaskRouteAuditRow {
  actorPseudonym: string;
  taskKey: string;
  oldAlias: string | null;
  newAlias: string | null;
  reason: string;
  createdAt: number;
}

export interface TaskRouteStore {
  list(projectId: string): Promise<TaskRouteRow[]>;
  listAudit(projectId: string, limit?: number): Promise<TaskRouteAuditRow[]>;
  /** Upsert or remove one pin; immutable audit row in the same transaction. */
  set(input: {
    projectId: string;
    taskKey: string;
    alias: string | null;
    actorPseudonym: string;
    reason: string;
    nowMs: number;
  }): Promise<{ changed: boolean; oldAlias: string | null }>;
}

/** Taxonomy key check shared by the admin boundary and the loader. */
export function isTaskRouteKey(taskKey: unknown): taskKey is string {
  return (
    typeof taskKey === "string" &&
    ((TASK_CLASSES as readonly string[]).includes(taskKey) ||
      TASK_SUBTYPES.includes(taskKey as (typeof TASK_SUBTYPES)[number]))
  );
}

export function parseTaskRouteRow(row: Record<string, unknown>): TaskRouteRow {
  return {
    taskKey: String(row.task_key),
    alias: String(row.alias),
    updatedAt: Number(row.updated_at),
    updatedBy: String(row.updated_by),
  };
}

/** D1 is canonical; mutation and audit share one transaction. */
export class D1TaskRouteStore implements TaskRouteStore {
  constructor(private readonly db: D1Database) {}

  async list(projectId: string): Promise<TaskRouteRow[]> {
    const result = await this.db
      .prepare(
        `SELECT task_key, alias, updated_at, updated_by
         FROM project_task_routes WHERE project_id = ?1 ORDER BY task_key`,
      )
      .bind(projectId)
      .all<Record<string, unknown>>();
    return result.results.map(parseTaskRouteRow);
  }

  async listAudit(projectId: string, limit = 20): Promise<TaskRouteAuditRow[]> {
    const result = await this.db
      .prepare(
        `SELECT actor_pseudonym, task_key, old_alias, new_alias, reason, created_at
         FROM project_task_route_audit WHERE project_id = ?1
         ORDER BY created_at DESC, id DESC LIMIT ?2`,
      )
      .bind(projectId, limit)
      .all<Record<string, unknown>>();
    return result.results.map((row) => ({
      actorPseudonym: String(row.actor_pseudonym),
      taskKey: String(row.task_key),
      oldAlias: typeof row.old_alias === "string" ? row.old_alias : null,
      newAlias: typeof row.new_alias === "string" ? row.new_alias : null,
      reason: String(row.reason),
      createdAt: Number(row.created_at),
    }));
  }

  async set(input: {
    projectId: string;
    taskKey: string;
    alias: string | null;
    actorPseudonym: string;
    reason: string;
    nowMs: number;
  }): Promise<{ changed: boolean; oldAlias: string | null }> {
    const existing = await this.db
      .prepare(`SELECT alias FROM project_task_routes WHERE project_id = ?1 AND task_key = ?2`)
      .bind(input.projectId, input.taskKey)
      .first<Record<string, unknown>>();
    const oldAlias = existing === null ? null : String(existing.alias);
    if (oldAlias === (input.alias ?? null)) return { changed: false, oldAlias };

    const auditId = crypto.randomUUID();
    const statements = [
      this.db.prepare(
        `INSERT INTO project_task_route_audit
           (id, project_id, actor_pseudonym, task_key, old_alias, new_alias, reason, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(
        auditId,
        input.projectId,
        input.actorPseudonym,
        input.taskKey,
        oldAlias,
        input.alias,
        input.reason,
        input.nowMs,
      ),
      input.alias === null
        ? this.db.prepare(
            `DELETE FROM project_task_routes WHERE project_id = ?1 AND task_key = ?2`,
          ).bind(input.projectId, input.taskKey)
        : this.db.prepare(
            `INSERT INTO project_task_routes (project_id, task_key, alias, updated_at, updated_by)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(project_id, task_key) DO UPDATE SET
               alias = excluded.alias, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
          ).bind(input.projectId, input.taskKey, input.alias, input.nowMs, input.actorPseudonym),
    ];
    await this.db.batch(statements);
    return { changed: true, oldAlias };
  }
}

/**
 * Resolve the effective pin map for a project. Any store failure
 * degrades to "no pins" — routing falls back to the scored plan.
 */
export async function resolveTaskRoutes(
  db: D1Database,
  projectId: string,
): Promise<Record<string, string>> {
  try {
    const rows = await new D1TaskRouteStore(db).list(projectId);
    const map: Record<string, string> = {};
    for (const row of rows) map[row.taskKey] = row.alias;
    return map;
  } catch {
    return {};
  }
}

/**
 * The operator pin for this request: the fine subtype first, then the
 * task family. Subtype keys win because they carry more intent.
 */
export function operatorPinFor(
  routes: Record<string, string>,
  taskClass: string,
  taskSubtype: string,
): string | null {
  if (taskSubtype !== "caller-declared" && routes[taskSubtype] !== undefined) {
    return routes[taskSubtype];
  }
  return routes[taskClass] ?? null;
}

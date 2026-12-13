/**
 * D1 authority for Stage-4 policy administration (ADR-0010 D4).
 *
 * Publish and rollback are ONE D1 `batch()` — per the official D1
 * Worker API contract, batched statements execute sequentially in a
 * single transaction and roll back together — ordered so the
 * "at least one accepted policy" invariant cannot break:
 *   1. append the audit row only while the target still has the required
 *      source status;
 *   2. conditionally ACCEPT the target, gated by that exact audit id;
 *   3. RETIRE every other accepted row under the same audit-id gate.
 * A stale/duplicate transition therefore changes and audits nothing.
 * Source: https://developers.cloudflare.com/d1/worker-api/d1-database/
 */
import type { AuditEventWrite } from "../experiments/types";

export type PolicyStatus = "draft" | "accepted" | "retired";

export interface PolicyMetaRow {
  version: string;
  status: PolicyStatus;
  docHash: string;
  createdAt: number;
  acceptedAt: number | null;
  createdByKeyId: string | null;
  createReason: string | null;
}

export interface PolicyVersionRow extends PolicyMetaRow {
  /** Raw stored document text; never returned to callers unvalidated. */
  documentText: string;
}

export interface PolicyAdminStore {
  listPolicies(projectId: string, limit: number, offset: number): Promise<PolicyMetaRow[]>;
  policyForVersion(projectId: string, version: string): Promise<PolicyVersionRow | null>;
  createDraft(
    row: {
      id: string;
      projectId: string;
      version: string;
      documentText: string;
      docHash: string;
      createdByKeyId: string;
      createReason: string;
      createdAt: number;
    },
    audit: AuditEventWrite,
  ): Promise<void>;
  /**
   * Atomically audit and accept the target version (which must currently
   * hold `requireStatus`), then retire every other accepted version.
   * Returns false when the status precondition no longer holds
   * (concurrent mutation); no audit or policy change occurs in that case.
   */
  acceptAndRetire(
    projectId: string,
    targetVersion: string,
    requireStatus: "draft" | "retired",
    audit: AuditEventWrite,
    nowMs: number,
  ): Promise<boolean>;
}

const META_COLUMNS = `version, status, doc_hash, created_at, accepted_at,
                      created_by_key_id, create_reason`;

function rowStrOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function rowToMeta(row: Record<string, unknown>): PolicyMetaRow {
  return {
    version: String(row.version),
    status: String(row.status) as PolicyStatus,
    docHash: String(row.doc_hash),
    createdAt: Number(row.created_at),
    acceptedAt: row.accepted_at === null ? null : Number(row.accepted_at),
    createdByKeyId: rowStrOrNull(row.created_by_key_id),
    createReason: rowStrOrNull(row.create_reason),
  };
}

export class D1PolicyAdminStore implements PolicyAdminStore {
  constructor(private readonly db: D1Database) {}

  async listPolicies(projectId: string, limit: number, offset: number): Promise<PolicyMetaRow[]> {
    const result = await this.db
      .prepare(
        `SELECT ${META_COLUMNS} FROM policies
         WHERE project_id = ?1 ORDER BY created_at DESC LIMIT ?2 OFFSET ?3`,
      )
      .bind(projectId, limit, offset)
      .all<Record<string, unknown>>();
    return result.results.map(rowToMeta);
  }

  async policyForVersion(projectId: string, version: string): Promise<PolicyVersionRow | null> {
    const row = await this.db
      .prepare(
        `SELECT ${META_COLUMNS}, document FROM policies
         WHERE project_id = ?1 AND version = ?2 LIMIT 1`,
      )
      .bind(projectId, version)
      .first<Record<string, unknown>>();
    if (row === null) return null;
    return { ...rowToMeta(row), documentText: String(row.document) };
  }

  async createDraft(
    row: {
      id: string;
      projectId: string;
      version: string;
      documentText: string;
      docHash: string;
      createdByKeyId: string;
      createReason: string;
      createdAt: number;
    },
    audit: AuditEventWrite,
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO policies (
             id, project_id, version, status, document, doc_hash,
             created_by_key_id, create_reason, created_at
           ) VALUES (?1,?2,?3,'draft',?4,?5,?6,?7,?8)`,
        )
        .bind(
          row.id,
          row.projectId,
          row.version,
          row.documentText,
          row.docHash,
          row.createdByKeyId,
          row.createReason,
          row.createdAt,
        ),
      this.db
        .prepare(
          `INSERT INTO audit_events (
             id, project_id, actor_key_id, actor_pseudonym, action,
             target_type, target_id, before_hash, after_hash, reason, created_at
           ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`,
        )
        .bind(
          audit.id,
          audit.projectId,
          audit.actorKeyId,
          audit.actorPseudonym,
          audit.action,
          audit.targetType,
          audit.targetId,
          audit.beforeHash,
          audit.afterHash,
          audit.reason,
          audit.createdAt,
        ),
    ]);
  }

  async acceptAndRetire(
    projectId: string,
    targetVersion: string,
    requireStatus: "draft" | "retired",
    audit: AuditEventWrite,
    nowMs: number,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO audit_events (
             id, project_id, actor_key_id, actor_pseudonym, action,
             target_type, target_id, before_hash, after_hash, reason, created_at
           )
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
           WHERE EXISTS (
             SELECT 1 FROM policies
             WHERE project_id = ?12 AND version = ?13 AND status = ?14
           )`,
        )
        .bind(
          audit.id,
          audit.projectId,
          audit.actorKeyId,
          audit.actorPseudonym,
          audit.action,
          audit.targetType,
          audit.targetId,
          audit.beforeHash,
          audit.afterHash,
          audit.reason,
          audit.createdAt,
          projectId,
          targetVersion,
          requireStatus,
        ),
      this.db
        .prepare(
          `UPDATE policies SET status = 'accepted', accepted_at = ?3
           WHERE project_id = ?1 AND version = ?2 AND status = ?4
             AND EXISTS (SELECT 1 FROM audit_events WHERE id = ?5)`,
        )
        .bind(projectId, targetVersion, nowMs, requireStatus, audit.id),
      this.db
        .prepare(
          `UPDATE policies SET status = 'retired'
           WHERE project_id = ?1 AND status = 'accepted' AND version <> ?2
             AND EXISTS (
               SELECT 1 FROM audit_events WHERE id = ?3
             )`,
        )
        .bind(projectId, targetVersion, audit.id),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }
}

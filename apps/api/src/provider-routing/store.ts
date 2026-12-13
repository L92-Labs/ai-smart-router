import type { ProviderRoutingConfig } from "./types";
import { DEFAULT_PROVIDER_ROUTING_CONFIG, parseProviderRoutingRow } from "./types";

export interface ProviderRoutingAuditRow {
  id: string;
  actorPseudonym: string;
  beforeHash: string;
  afterHash: string;
  reason: string;
  createdAt: number;
}

export class D1ProviderRoutingStore {
  constructor(private readonly db: D1Database) {}

  async get(projectId: string): Promise<{ config: ProviderRoutingConfig; updatedAt: number | null }> {
    const row = await this.db
      .prepare(
        `SELECT mode, pinned_provider, allow_fallbacks, zdr, data_collection,
                preferred_max_latency_seconds, preferred_min_throughput, updated_at
         FROM provider_routing_config WHERE project_id = ?1 LIMIT 1`,
      )
      .bind(projectId)
      .first<Record<string, unknown>>();
    if (row === null) return { config: DEFAULT_PROVIDER_ROUTING_CONFIG, updatedAt: null };
    return {
      config: parseProviderRoutingRow({
        mode: String(row.mode),
        pinnedProvider: typeof row.pinned_provider === "string" ? row.pinned_provider : null,
        allowFallbacks: Number(row.allow_fallbacks) === 1,
        zdr: Number(row.zdr) === 1,
        dataCollection: String(row.data_collection),
        preferredMaxLatencySeconds: typeof row.preferred_max_latency_seconds === "number" ? row.preferred_max_latency_seconds : null,
        preferredMinThroughput: typeof row.preferred_min_throughput === "number" ? row.preferred_min_throughput : null,
      }),
      updatedAt: Number(row.updated_at),
    };
  }

  async update(
    projectId: string,
    config: ProviderRoutingConfig,
    actor: { keyId: string; pseudonym: string },
    audit: { id: string; beforeHash: string; afterHash: string; reason: string; createdAt: number },
  ): Promise<void> {
    await this.db.batch([
      this.db.prepare(
        `INSERT INTO provider_routing_config
          (project_id, mode, pinned_provider, allow_fallbacks, zdr, data_collection,
           preferred_max_latency_seconds, preferred_min_throughput,
           updated_by_key_id, updated_at, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10)
         ON CONFLICT(project_id) DO UPDATE SET
           mode=excluded.mode, pinned_provider=excluded.pinned_provider,
           allow_fallbacks=excluded.allow_fallbacks, zdr=excluded.zdr,
           data_collection=excluded.data_collection,
           preferred_max_latency_seconds=excluded.preferred_max_latency_seconds,
           preferred_min_throughput=excluded.preferred_min_throughput,
           updated_by_key_id=excluded.updated_by_key_id, updated_at=excluded.updated_at`,
      ).bind(
        projectId,
        config.mode,
        config.pinnedProvider,
        config.allowFallbacks ? 1 : 0,
        config.zdr ? 1 : 0,
        config.dataCollection,
        config.preferredMaxLatencySeconds,
        config.preferredMinThroughput,
        actor.keyId,
        audit.createdAt,
      ),
      this.db.prepare(
        `INSERT INTO provider_routing_audit
          (id, project_id, actor_key_id, actor_pseudonym, before_hash, after_hash, reason, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
      ).bind(
        audit.id,
        projectId,
        actor.keyId,
        actor.pseudonym,
        audit.beforeHash,
        audit.afterHash,
        audit.reason,
        audit.createdAt,
      ),
    ]);
  }

  async listAudit(projectId: string, limit = 20): Promise<ProviderRoutingAuditRow[]> {
    const result = await this.db
      .prepare(
        `SELECT id, actor_pseudonym, before_hash, after_hash, reason, created_at
         FROM provider_routing_audit WHERE project_id = ?1
         ORDER BY created_at DESC, id DESC LIMIT ?2`,
      )
      .bind(projectId, limit)
      .all<Record<string, unknown>>();
    return result.results.map((row) => ({
      id: String(row.id),
      actorPseudonym: String(row.actor_pseudonym),
      beforeHash: String(row.before_hash),
      afterHash: String(row.after_hash),
      reason: String(row.reason),
      createdAt: Number(row.created_at),
    }));
  }
}

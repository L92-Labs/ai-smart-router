/**
 * Repository interfaces over the Stage 1 D1 tables plus the D1
 * implementations. Interfaces exist so tests (and future stages) can
 * substitute fakes; nothing else in the app touches raw SQL (TRD §13).
 */
import type { AppEnv } from "../config";
import { MODEL_POOLS, type ModelPool } from "@ai-smart-router/shared";
import { parseShadowProjectConfig, type ShadowProjectConfig } from "../shadow/types";

/** Row of `api_keys` as far as authentication needs it. */
export interface ApiKeyRow {
  id: string;
  prefix: string;
  key_salt: string;
  key_hash: string;
  project_id: string;
  role: string;
  status: string;
  created_at: number;
}

/** Canonical project record resolved from the authenticated key. */
export interface ProjectRecord {
  id: string;
  name: string;
  environment: string;
  status: string;
  defaultMode: string;
  defaultPool: ModelPool;
  allowedModels: readonly string[];
  dailyRequestLimit: number;
  /** Stable pseudonym for logs/metrics — never the project name. */
  pseudonym: string;
  shadow: ShadowProjectConfig;
}

export interface ProjectKeyStore {
  findByKeyPrefix(prefix: string): Promise<{ key: ApiKeyRow; project: ProjectRecord } | null>;
  touchKey(id: string, ts: number): Promise<void>;
}

export interface UsageStore {
  /** Atomically increment and return the day's request count. */
  incrementRequests(projectId: string, day: string): Promise<number>;
}

/** Accepted-policy row as far as the policy loader needs it. */
export interface AcceptedPolicyRow {
  version: string;
  docHash: string;
  /** Raw JSON document text exactly as stored. */
  documentText: string;
}

export interface PolicyStore {
  /**
   * Latest accepted policy for a project. D1 is canonical; the loader
   * re-validates the document and its hash before trusting it
   * (ADR-0008 D2).
   */
  findAcceptedPolicy(projectId: string): Promise<AcceptedPolicyRow | null>;
}

export interface Stores {
  keys: ProjectKeyStore;
  usage: UsageStore;
  policies: PolicyStore;
}

function parseAllowedModels(raw: unknown): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : "[]");
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** Treat invalid or legacy D1 values as the original unrestricted default. */
export function parseModelPool(raw: unknown): ModelPool {
  return raw === "all" ||
    (typeof raw === "string" && Object.hasOwn(MODEL_POOLS, raw))
    ? raw as ModelPool
    : "all";
}

/** D1-backed repositories. SQL is fixed; parameters are always bound. */
export class D1Stores implements Stores {
  constructor(private readonly db: D1Database) {}

  readonly keys: ProjectKeyStore = {
    findByKeyPrefix: async (prefix: string) => {
      const row = await this.db
        .prepare(
          `SELECT k.id, k.prefix, k.key_salt, k.key_hash, k.role, k.status, k.created_at,
                  p.id AS project_id, p.name, p.environment, p.status AS project_status,
                  p.default_mode, p.default_pool, p.allowed_models, p.daily_request_limit,
                  p.shadow_enabled, p.shadow_target_alias, p.shadow_sample_bps,
                  p.shadow_per_request_cap_microusd, p.shadow_daily_cap_microusd,
                  p.shadow_capture_content, p.shadow_retention_days
           FROM api_keys k JOIN projects p ON p.id = k.project_id
           WHERE k.prefix = ?1 LIMIT 1`,
        )
        .bind(prefix)
        .first<Record<string, unknown>>();
      if (row === null) return null;
      return {
        key: {
          id: String(row.id),
          prefix: String(row.prefix),
          key_salt: String(row.key_salt),
          key_hash: String(row.key_hash),
          project_id: String(row.project_id),
          role: String(row.role),
          status: String(row.status),
          created_at: Number(row.created_at),
        },
        project: {
          id: String(row.project_id),
          name: String(row.name),
          environment: String(row.environment),
          status: String(row.project_status),
          defaultMode: String(row.default_mode),
          defaultPool: parseModelPool(row.default_pool),
          allowedModels: parseAllowedModels(row.allowed_models),
          dailyRequestLimit: Number(row.daily_request_limit),
          pseudonym: `prj_${await sha256Hex16(String(row.project_id))}`,
          shadow: parseShadowProjectConfig(row),
        },
      };
    },
    touchKey: async (id: string, ts: number) => {
      await this.db.prepare("UPDATE api_keys SET last_used_at = ?1 WHERE id = ?2").bind(ts, id).run();
    },
  };

  readonly usage: UsageStore = {
    incrementRequests: async (projectId: string, day: string) => {
      const row = await this.db
        .prepare(
          `INSERT INTO project_usage (project_id, day, requests) VALUES (?1, ?2, 1)
           ON CONFLICT(project_id, day) DO UPDATE SET requests = requests + 1
           RETURNING requests AS n`,
        )
        .bind(projectId, day)
        .first<{ n: number }>();
      return row === null ? 0 : Number(row.n);
    },
  };

  readonly policies: PolicyStore = {
    findAcceptedPolicy: async (projectId: string) => {
      const row = await this.db
        .prepare(
          `SELECT version, doc_hash, document FROM policies
           WHERE project_id = ?1 AND status = 'accepted'
           ORDER BY accepted_at DESC, created_at DESC LIMIT 1`,
        )
        .bind(projectId)
        .first<{ version: string; doc_hash: string; document: string }>();
      if (row === null) return null;
      return {
        version: String(row.version),
        docHash: String(row.doc_hash),
        documentText: String(row.document),
      };
    },
  };
}

/** Resolve the stores for a request (D1 today; fakes in tests). */
export function storesFor(env: AppEnv): Stores {
  return new D1Stores(env.DB);
}

async function sha256Hex16(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest).subarray(0, 8);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** UTC YYYY-MM-DD for the daily budget bucket. */
export function dayUtc(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

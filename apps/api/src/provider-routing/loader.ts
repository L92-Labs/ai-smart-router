import type { AppEnv } from "../config";
import { D1ProviderRoutingStore } from "./store";
import {
  DEFAULT_PROVIDER_ROUTING_CONFIG,
  parseProviderRoutingConfig,
  type ProviderRoutingConfig,
} from "./types";

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_TTL_SECONDS = 3_600;

export function providerRoutingSnapshotKey(projectId: string): string {
  return `provider-routing:v${SNAPSHOT_VERSION}:${projectId}`;
}

function parseSnapshot(raw: string | null): ProviderRoutingConfig | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    if (record.version !== SNAPSHOT_VERSION) return null;
    return parseProviderRoutingConfig(record.config);
  } catch {
    return null;
  }
}

export async function resolveProviderRouting(
  env: AppEnv,
  projectId: string,
): Promise<{ config: ProviderRoutingConfig; source: "kv" | "d1" | "default"; snapshotWrite?: Promise<void> }> {
  const key = providerRoutingSnapshotKey(projectId);
  const cached = parseSnapshot(await env.CACHE.get(key).catch(() => null));
  if (cached !== null) return { config: cached, source: "kv" };
  try {
    const current = await new D1ProviderRoutingStore(env.DB).get(projectId);
    const source = current.updatedAt === null ? "default" : "d1";
    return {
      config: current.config,
      source,
      snapshotWrite: env.CACHE.put(
        key,
        JSON.stringify({ version: SNAPSHOT_VERSION, config: current.config }),
        { expirationTtl: SNAPSHOT_TTL_SECONDS },
      ),
    };
  } catch {
    return { config: DEFAULT_PROVIDER_ROUTING_CONFIG, source: "default" };
  }
}

/** Pools narrow project permission; they never grant access to a model. */
import { MODEL_POOLS, type ModelPool } from "@ai-smart-router/shared";
export { MODEL_POOLS } from "@ai-smart-router/shared";

export function scopeModelPool(pool: ModelPool, allowed: readonly string[], projectDefault: string) {
  if (pool === "all") return { allowlist: new Set(allowed), baseline: projectDefault };
  const config = MODEL_POOLS[pool];
  const members: readonly string[] = config.aliases;
  return { allowlist: new Set(allowed.filter((alias) => members.includes(alias))), baseline: config.baseline };
}

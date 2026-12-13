/** Scheduled Stage-3 cleanup: expire captures and report abandoned claims. */
import type { AppEnv } from "../config";
import { D1ShadowStore, type ShadowStore } from "./store";

export const SHADOW_ABANDONED_AFTER_MS = 30 * 60 * 1000;
export const SHADOW_RETENTION_BATCH = 100;

export interface RetentionResult {
  deletedCaptures: number;
  abandonedClaims: number;
}

export async function runShadowRetention(
  env: AppEnv,
  nowMs: number = Date.now(),
  store: ShadowStore = new D1ShadowStore(env.DB),
): Promise<RetentionResult> {
  let deletedCaptures = 0;
  const expired = await store.expiredCaptures(nowMs, SHADOW_RETENTION_BATCH);
  for (const capture of expired) {
    try {
      await env.DATA.delete(capture.r2Key);
      await store.clearCapture(capture.jobId, nowMs);
      deletedCaptures += 1;
    } catch {
      // Leave the D1 reference intact so the next cron retries deletion.
    }
  }
  const abandonedClaims = await store.markAbandoned(
    nowMs - SHADOW_ABANDONED_AFTER_MS,
    nowMs,
  );
  return { deletedCaptures, abandonedClaims };
}

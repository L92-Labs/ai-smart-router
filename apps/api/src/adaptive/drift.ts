/**
 * Scheduled Stage-5 maintenance (ADR-0011 D9): drift sweep with atomic
 * reversion, observation/outcome retention, and idempotent scheduled
 * training triggers. Failures are observed metadata-only and never affect
 * the Stage-3/4 work that shares the scheduled handler.
 */
import type { AppEnv } from "../config";
import { validateRouterEnv } from "../env";
import type { ModelPool, RouterAdaptiveCohort } from "@ai-smart-router/shared";
import { D1AdaptiveStore, type AdaptiveStoreInterface, type DriftArmStats } from "./store";
import { dayUtc } from "../db/repositories";
import { sha256Hex } from "../util/canonical";

export const ADAPTIVE_SWEEP_BATCH = 25;

export interface DriftEvaluation {
  deploymentId: string;
  projectId: string;
  pool: ModelPool;
  decision: "hold" | "revert";
  breaches: string[];
  learned: { n: number; errorRate: number; successRate: number; labeledN: number; meanReward: number | null; p95DurationMs: number | null; costPerSuccessMicrousd: number | null };
  staticArm: { n: number; errorRate: number; successRate: number; labeledN: number; meanReward: number | null; p95DurationMs: number | null; costPerSuccessMicrousd: number | null };
  reverted: boolean;
}

const LEARNED_COHORTS: readonly RouterAdaptiveCohort[] = ["learned", "explore"];
const STATIC_COHORTS: readonly RouterAdaptiveCohort[] = ["holdout", "safe"];

/**
 * Pure drift evaluation over per-arm aggregates. Reversion requires the
 * configured minimum sample in BOTH arms and a quality or error
 * regression beyond the configured thresholds; missing evidence holds
 * (no reversion, no promotion, no activation).
 */
export function evaluateDrift(
  learned: Pick<DriftArmStats, "n" | "successes" | "errorRate"> & Partial<Pick<DriftArmStats, "labeledN" | "meanReward" | "p95DurationMs" | "costPerSuccessMicrousd">>,
  staticArm: Pick<DriftArmStats, "n" | "successes" | "errorRate"> & Partial<Pick<DriftArmStats, "labeledN" | "meanReward" | "p95DurationMs" | "costPerSuccessMicrousd">>,
  config: {
    driftMinSamples: number;
    driftMaxQualityDrop: number;
    driftMaxErrorDelta: number;
    requiredCostReductionBps?: number;
  },
): { decision: "hold" | "revert"; breaches: string[] } {
  const breaches: string[] = [];
  if (learned.n < config.driftMinSamples || staticArm.n < config.driftMinSamples) {
    return { decision: "hold", breaches: [] };
  }
  const learnedSuccessRate = learned.n === 0 ? 0 : learned.successes / learned.n;
  const staticSuccessRate = staticArm.n === 0 ? 0 : staticArm.successes / staticArm.n;
  if (learnedSuccessRate < staticSuccessRate - config.driftMaxQualityDrop) {
    breaches.push("success_regression");
  }
  if (learned.errorRate > staticArm.errorRate + config.driftMaxErrorDelta) {
    breaches.push("error_regression");
  }
  if ((learned.labeledN ?? 0) >= config.driftMinSamples &&
      (staticArm.labeledN ?? 0) >= config.driftMinSamples &&
      learned.meanReward !== null && learned.meanReward !== undefined &&
      staticArm.meanReward !== null && staticArm.meanReward !== undefined &&
      learned.meanReward < staticArm.meanReward - config.driftMaxQualityDrop) {
    breaches.push("labeled_quality_regression");
  }
  if (learned.p95DurationMs !== null && learned.p95DurationMs !== undefined &&
      staticArm.p95DurationMs !== null && staticArm.p95DurationMs !== undefined &&
      staticArm.p95DurationMs > 0 && learned.p95DurationMs > staticArm.p95DurationMs * 1.25) {
    breaches.push("latency_regression");
  }
  if (config.requiredCostReductionBps !== undefined &&
      learned.costPerSuccessMicrousd !== null && learned.costPerSuccessMicrousd !== undefined &&
      staticArm.costPerSuccessMicrousd !== null && staticArm.costPerSuccessMicrousd !== undefined &&
      staticArm.costPerSuccessMicrousd > 0 &&
      learned.costPerSuccessMicrousd > staticArm.costPerSuccessMicrousd * (1 - config.requiredCostReductionBps / 10_000)) {
    breaches.push("cost_regression");
  }
  return breaches.length === 0
    ? { decision: "hold", breaches: [] }
    : { decision: "revert", breaches };
}

/** Read-only evaluation for status surfaces; never mutates deployment state. */
export async function inspectDeploymentDrift(
  store: AdaptiveStoreInterface,
  deployment: { id: string; projectId: string; activatedAt: number; pool?: ModelPool },
): Promise<DriftEvaluation> {
  const pool = deployment.pool ?? "all";
  const { config } = await store.getConfig(deployment.projectId);
  const [learned, staticArm] = await Promise.all([
    store.driftArmStats(deployment.id, deployment.activatedAt, LEARNED_COHORTS, pool),
    store.driftArmStats(deployment.id, deployment.activatedAt, STATIC_COHORTS, pool),
  ]);
  const evaluation = evaluateDrift(learned, staticArm, config);
  const base: DriftEvaluation = {
    deploymentId: deployment.id,
    projectId: deployment.projectId,
    pool,
    decision: evaluation.decision,
    breaches: evaluation.breaches,
    learned: {
      n: learned.n,
      errorRate: learned.errorRate,
      successRate: learned.n === 0 ? 0 : learned.successes / learned.n,
      labeledN: learned.labeledN,
      meanReward: learned.meanReward,
      p95DurationMs: learned.p95DurationMs,
      costPerSuccessMicrousd: learned.costPerSuccessMicrousd,
    },
    staticArm: {
      n: staticArm.n,
      errorRate: staticArm.errorRate,
      successRate: staticArm.n === 0 ? 0 : staticArm.successes / staticArm.n,
      labeledN: staticArm.labeledN,
      meanReward: staticArm.meanReward,
      p95DurationMs: staticArm.p95DurationMs,
      costPerSuccessMicrousd: staticArm.costPerSuccessMicrousd,
    },
    reverted: false,
  };
  return base;
}

/** Evaluate one active deployment; revert atomically on breach. */
export async function evaluateDeploymentDrift(
  store: AdaptiveStoreInterface,
  deployment: { id: string; projectId: string; activatedAt: number; pool?: ModelPool },
  nowMs: number,
): Promise<DriftEvaluation> {
  const base = await inspectDeploymentDrift(store, deployment);
  if (base.decision !== "revert") return base;

  const reason = `adaptive drift revert: ${base.breaches.join(",")}`.slice(0, 280);
  const reverted = base.pool === "all" ? await store.revertDeployment(
    deployment.projectId,
    { keyId: null, pseudonym: "system" },
    reason,
    {
      id: `aaudit-drift-${deployment.id}-${nowMs}`,
      projectId: deployment.projectId,
      actorKeyId: null,
      actorPseudonym: "system",
      action: "adaptive_reverted",
      targetType: "adaptive_deployment",
      targetId: deployment.id,
      beforeHash: null,
      afterHash: null,
      reason,
      createdAt: nowMs,
    },
    nowMs,
  ) : await store.revertPoolServing(
    deployment.projectId, base.pool, { keyId: null, pseudonym: "system" },
    reason, `aaudit-pool-drift-${deployment.id}-${nowMs}`, nowMs,
  );
  return { ...base, reverted };
}

export interface DriftSweepResult {
  evaluated: number;
  reverted: number;
  failed: number;
}

/** Keyset-paged sweep over every active deployment (idempotent). */
export async function runAdaptiveDriftSweep(
  env: AppEnv,
  nowMs: number = Date.now(),
  store: AdaptiveStoreInterface = new D1AdaptiveStore(env.DB),
): Promise<DriftSweepResult> {
  const envValidation = validateRouterEnv(env);
  if (!envValidation.ok || !envValidation.config.liveLearningEnabled) {
    return { evaluated: 0, reverted: 0, failed: 0 };
  }
  let evaluated = 0;
  let reverted = 0;
  let failed = 0;
  let cursor: { projectId: string; id: string } | undefined;
  for (;;) {
    let page: Array<{ id: string; projectId: string; activatedAt: number }>;
    try {
      page = await store.listActiveDeploymentPage(ADAPTIVE_SWEEP_BATCH, cursor);
    } catch {
      failed += 1;
      break;
    }
    for (const deployment of page) {
      try {
        const result = await evaluateDeploymentDrift(store, deployment, nowMs);
        evaluated += 1;
        if (result.reverted) reverted += 1;
      } catch {
        failed += 1;
      }
    }
    if (page.length < ADAPTIVE_SWEEP_BATCH) break;
    const last = page[page.length - 1];
    if (last === undefined) break;
    cursor = { projectId: last.projectId, id: last.id };
  }
  let poolCursor: { projectId: string; pool: Exclude<ModelPool, "all">; id: string } | undefined;
  for (;;) {
    let page: Awaited<ReturnType<AdaptiveStoreInterface["listActivePoolServingPage"]>>;
    try {
      page = await store.listActivePoolServingPage(ADAPTIVE_SWEEP_BATCH, poolCursor);
    } catch {
      failed += 1;
      break;
    }
    for (const deployment of page) {
      try {
        const result = await evaluateDeploymentDrift(store, deployment, nowMs);
        evaluated += 1;
        if (result.reverted) reverted += 1;
      } catch {
        failed += 1;
      }
    }
    if (page.length < ADAPTIVE_SWEEP_BATCH) break;
    const last = page[page.length - 1];
    if (last === undefined) break;
    poolCursor = { projectId: last.projectId, pool: last.pool, id: last.id };
  }
  return { evaluated, reverted, failed };
}

/** Retention: delete Stage-5 observations/outcomes past the window. */
export async function runAdaptiveRetention(
  env: AppEnv,
  nowMs: number = Date.now(),
  store: AdaptiveStoreInterface = new D1AdaptiveStore(env.DB),
): Promise<{ deleted: number; failed: boolean }> {
  let deleted = 0;
  let cursor: string | undefined;
  try {
    for (;;) {
      const page = await store.listRetentionPolicies(ADAPTIVE_SWEEP_BATCH, cursor);
      for (const policy of page) {
        const cutoff = nowMs - policy.retentionDays * 86_400_000;
        deleted += await store.deleteOlderThan(policy.projectId, cutoff);
      }
      if (page.length < ADAPTIVE_SWEEP_BATCH) break;
      cursor = page[page.length - 1]?.projectId;
      if (cursor === undefined) break;
    }
    return { deleted, failed: false };
  } catch {
    return { deleted, failed: true };
  }
}

/** Scheduled training triggers: one idempotent instance per enabled project per UTC day. */
export async function triggerScheduledAdaptiveRuns(env: AppEnv, nowMs: number = Date.now()): Promise<{
  triggered: number;
  failed: number;
}> {
  const envValidation = validateRouterEnv(env);
  if (!envValidation.ok || !envValidation.config.liveLearningEnabled) {
    return { triggered: 0, failed: 0 };
  }
  const store = new D1AdaptiveStore(env.DB);
  const workflow = env.ADAPTIVE_WORKFLOW;
  if (workflow === undefined) return { triggered: 0, failed: 0 };
  const day = dayUtc(nowMs);
  let triggered = 0;
  let failed = 0;
  let cursor: string | undefined;
  for (;;) {
    let page: string[];
    try {
      page = await store.listEnabledProjectIds(ADAPTIVE_SWEEP_BATCH, cursor);
    } catch {
      failed += 1;
      break;
    }
    for (const projectId of page) {
      const projectToken = (await sha256Hex(projectId)).slice(0, 16);
      const instanceId = `arun-sched-${day}-${projectToken}`;
      try {
        await workflow.create({
          id: instanceId,
          params: { projectId, runId: instanceId, source: "scheduled" },
        });
        triggered += 1;
      } catch (err) {
        // A duplicate instance id means today's run was already created —
        // idempotent success. Anything else is observed metadata-only.
        const message = err instanceof Error ? err.message : String(err);
        if (!/already exist|duplicate|exists/i.test(message)) {
          failed += 1;
        } else {
          triggered += 1;
        }
      }
    }
    if (page.length < ADAPTIVE_SWEEP_BATCH) break;
    cursor = page[page.length - 1];
  }
  return { triggered, failed };
}

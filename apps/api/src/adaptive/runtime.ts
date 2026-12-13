/**
 * Runtime adaptive overlay resolution (Stage 5, ADR-0011 D9).
 *
 * For `auto:*` requests only: load the active deployment and the exact
 * segment route (falling back to the task-family key), re-apply hard
 * filters and promotion state, and derive the serving cohort. Holdout and
 * safe cohorts always serve the literal `static:baseline` route;
 * learned/explore cohorts serve a currently accepted, hard-eligible
 * promoted candidate. Every degradation path returns a safe/static
 * decision — never exploratory. The caller's request/session ids are
 * never bucket inputs; holdout/exploration use a server-owned nonce.
 */
import type { ModelPool, RouterAdaptiveCohort, RouterAdaptiveReason } from "@ai-smart-router/shared";
import type { AdaptiveStoreInterface } from "./store";
import type { AdaptiveDeploymentRow, AdaptivePoolServingRow, AdaptiveSegmentRouteRow } from "./types";
import { ADAPTIVE_SAFE_SELECTOR } from "./types";
import {
  segmentComponents,
  segmentKey as buildSegmentKey,
  legacySegmentKey,
  taskFamilyComponents,
  validateSegmentKey,
  type SegmentComponents,
} from "./segments";
import { exploreBucket, holdoutBucket, isExplore, isHoldout, poolCanaryBucket } from "./explore";
import type { Mode } from "../routing/policy";
import type { RequestFeatures } from "../routing/features";

export interface AdaptiveOverlayInput {
  store: AdaptiveStoreInterface;
  derivationKey: string | undefined;
  projectId: string;
  policyVersion: string;
  policyHash: string;
  /** False for fallback/default policy or an unhealthy canonical D1 read. */
  policyAuthoritative: boolean;
  /** Effective authenticated project/caller pool, never a prompt instruction. */
  pool?: ModelPool;
  /** Server-owned per-request nonce; never caller input. */
  nonce: string;
  features: RequestFeatures;
  mode: Mode;
  /** Environment-wide kill switch. OFF always overrides project config. */
  liveLearningAllowed: boolean;
}

export type AdaptiveOverlay =
  | { active: false }
  | {
      active: true;
      deployment: AdaptiveDeploymentRow | AdaptivePoolServingRow;
      segmentKey: string;
      segmentComponents: SegmentComponents | null;
      route: AdaptiveSegmentRouteRow | null;
      cohort: RouterAdaptiveCohort;
      reason: RouterAdaptiveReason;
      /** Learned/explore candidate alias to serve (null for holdout/safe). */
      alias: string | null;
      explorationAlias: string | null;
    };

/** Step 1: deployment + segment route lookup (bounded indexed reads). */
async function resolveRoute(
  store: AdaptiveStoreInterface,
  projectId: string,
  features: RequestFeatures,
  mode: Mode,
  pool: ModelPool,
): Promise<{ deployment: AdaptiveDeploymentRow | AdaptivePoolServingRow; route: AdaptiveSegmentRouteRow | null; exactKey: string; familyKey: string } | null> {
  const deployment = pool === "all"
    ? await store.findActiveDeployment(projectId).catch(() => null)
    : await store.findActivePoolServing(projectId, pool).catch(() => null);
  if (deployment === null) return null;
  const exactComponents = segmentComponents(features, mode);
  const familyComponents = taskFamilyComponents(features.taskClass);
  const exactKey = buildSegmentKey(exactComponents);
  const familyKey = buildSegmentKey(familyComponents);
  const route =
    (await store.segmentRoute(deployment.runId, exactKey).catch(() => null)) ??
    (await store.segmentRoute(deployment.runId, familyKey).catch(() => null)) ??
    (await store.segmentRoute(deployment.runId, legacySegmentKey(exactComponents)).catch(() => null)) ??
    (await store.segmentRoute(deployment.runId, legacySegmentKey(familyComponents)).catch(() => null));
  return { deployment, route, exactKey, familyKey };
}

/**
 * Resolve the adaptive overlay for one request. Failures (D1, derivation
 * key, invalid rows) degrade to `active: false` — ordinary Stage-2
 * routing, never a delay or a denial. Bounded indexed reads only
 * (config, deployment, exact segment route, family segment route,
 * promotion state).
 */
export async function resolveAdaptiveOverlay(input: AdaptiveOverlayInput): Promise<AdaptiveOverlay> {
  const { store, derivationKey, projectId, nonce, features, mode, liveLearningAllowed } = input;
  const pool = input.pool ?? "all";
  if (!liveLearningAllowed) return { active: false };
  if (!input.policyAuthoritative) return { active: false };
  if (derivationKey === undefined || derivationKey.length === 0) return { active: false };

  const { config } = await store.getConfig(projectId).catch(() => ({ config: null, updatedAt: null }));
  if (config === null || !config.enabled) return { active: false };

  const canaryBps = pool === "all" ? null : await store.poolCanaryBps(projectId, pool).catch(() => 0);
  if (canaryBps === 0) return { active: false };

  const resolved = await resolveRoute(store, projectId, features, mode, pool);
  if (resolved === null) return { active: false };
  const { deployment, route, exactKey } = resolved;
  if (pool === "all") {
    if (!("sourcePolicyVersion" in deployment) || deployment.sourcePolicyVersion !== input.policyVersion ||
      deployment.sourcePolicyHash !== input.policyHash) return { active: false };
  } else {
    const head = await store.findPoolDeploymentHead(projectId, pool).catch(() => null);
    if (head === null || !("deploymentId" in deployment) || head.id !== deployment.deploymentId ||
      head.sourcePolicyVersion !== input.policyVersion || head.sourcePolicyHash !== input.policyHash) {
      return { active: false };
    }
  }
  if (pool !== "all" && canaryBps !== null &&
    (await poolCanaryBucket({ derivationKey, projectId, pool, runId: deployment.runId, nonce })) >= canaryBps) {
    return { active: false };
  }

  // Holdout: immutable static baseline cohort at the configured bps,
  // bucketed on server-owned inputs only.
  if (
    isHoldout(
      await holdoutBucket({ derivationKey, projectId, runId: deployment.runId, nonce, pool }),
      config.holdoutBps,
    )
  ) {
    return {
      active: true,
      deployment,
      segmentKey: exactKey,
      segmentComponents: validateSegmentKey(exactKey),
      route,
      cohort: "holdout",
      reason: "holdout",
      alias: null,
      explorationAlias: null,
    };
  }

  // High-risk, unknown-task, and tool/side-effect traffic never enters a
  // learned route or exploration (ADR-0011 D6): serve literal safe static.
  const unsafeSegment =
    features.riskClass === "high" ||
    features.taskClass === "unknown" ||
    features.tools === true;

  if (route === null || !route.confident) {
    return {
      active: true,
      deployment,
      segmentKey: exactKey,
      segmentComponents: validateSegmentKey(exactKey),
      route,
      cohort: "safe",
      reason: route === null ? "segment_missing" : "safe_static",
      alias: null,
      explorationAlias: null,
    };
  }

  // Serve-time revalidation: the selected alias must still be an accepted
  // promotion (the caller re-vets hard filters via candidateForAlias).
  const selected = route.selectedAlias === ADAPTIVE_SAFE_SELECTOR ? null : route.selectedAlias;
  const candidates = [selected, route.explorationAlias].filter(
    (alias): alias is string => alias !== null,
  );
  const accepted = pool === "all"
    ? await store.acceptedAliases(projectId, candidates).catch(() => new Set<string>())
    : await store.acceptedPoolAliases(projectId, pool, candidates).catch(() => new Set<string>());

  if (unsafeSegment || selected === null || !accepted.has(selected)) {
    return {
      active: true,
      deployment,
      segmentKey: exactKey,
      segmentComponents: validateSegmentKey(exactKey),
      route,
      cohort: "safe",
      reason: unsafeSegment || selected === null ? "safe_static" : "promotion_revoked",
      alias: null,
      explorationAlias: null,
    };
  }

  const explorationAlias =
    route.explorationAlias !== null && accepted.has(route.explorationAlias)
      ? route.explorationAlias
      : null;
  if (
    explorationAlias !== null &&
    config.explorationBps > 0 &&
    isExplore(
      await exploreBucket({ derivationKey, projectId, runId: deployment.runId, segmentKey: route.segmentKey, nonce, pool }),
      config.explorationBps,
    )
  ) {
    return {
      active: true,
      deployment,
      segmentKey: route.segmentKey,
      segmentComponents: validateSegmentKey(route.segmentKey),
      route,
      cohort: "explore",
      reason: "explore",
      alias: explorationAlias,
      explorationAlias,
    };
  }

  return {
    active: true,
    deployment,
    segmentKey: route.segmentKey,
    segmentComponents: validateSegmentKey(route.segmentKey),
    route,
    cohort: "learned",
    reason: "learned_hit",
    alias: selected,
    explorationAlias,
  };
}

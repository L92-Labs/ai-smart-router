/**
 * AdaptivePolicyWorkflow — Stage-5 policy-learning Workflow (ADR-0011 D8).
 *
 * Uses the current official Cloudflare Workflows contract: the class
 * extends `WorkflowEntrypoint` (imported from `cloudflare:workers`) and
 * `run()` performs all state-changing work inside durable `step.do`
 * blocks with small serializable results. Evidence windows are pinned to
 * the claim time, so a step replayed after a restart reloads the same
 * deterministic pages.
 *
 * The Workflow NEVER activates, publishes, or replaces traffic. Triggered
 * by the scheduled handler (one idempotent instance per enabled project
 * per UTC day) or by the admin run API (opaque project-scoped instance
 * id). Sources:
 * https://developers.cloudflare.com/workflows/build/workers-api/
 * https://developers.cloudflare.com/workflows/build/trigger-workflows/
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { ModelPool } from "@ai-smart-router/shared";
import type { AppEnv } from "../config";
import { D1AdaptiveStore } from "./store";
import {
  claimAdaptiveRun,
  evaluateEvidence,
  fitEvidence,
  gateEvidence,
  loadEvidenceForRun,
  materializeAdaptiveRun,
  policyEligibleAliases,
  type ClaimResult,
  type EvidenceSummary,
  type FitSummary,
  type GateSummary,
} from "./training";

export interface AdaptiveRunParams {
  projectId: string;
  runId: string;
  source: "scheduled" | "admin";
  pool?: ModelPool;
}

/** Small serializable step results only (Rpc.Serializable). */
export interface SnapshotStepResult {
  status: ClaimResult["status"];
  pool: ModelPool;
  config: ClaimResult["config"];
  configHash: string | null;
  policyVersion: string | null;
  policyHash: string | null;
  policyDocumentText: string | null;
  promotedAliases: string[];
  allowlist: string[];
  windowStart: number;
  windowEnd: number;
  runState: ClaimResult["runState"];
  storedDecision: ClaimResult["storedDecision"];
}

export interface EvidenceStepResult extends EvidenceSummary {
  ok: boolean;
}

export interface FitStepResult extends FitSummary {
  ok: boolean;
}

export interface HoldoutStepResult {
  ok: boolean;
  gateSummary: GateSummary;
}

export interface MaterializeStepResult {
  decision: "eligible" | "rejected";
  materialized: boolean;
}

export class AdaptivePolicyWorkflow extends WorkflowEntrypoint<AppEnv, AdaptiveRunParams> {
  async run(
    event: Readonly<WorkflowEvent<AdaptiveRunParams>>,
    step: WorkflowStep,
  ): Promise<MaterializeStepResult | SnapshotStepResult> {
    const params = event.payload;
    const store = () => new D1AdaptiveStore(this.env.DB);
    const base = {
      store: store(),
      derivationKey: this.env.ROUTER_DERIVATION_KEY ?? "",
      projectId: params.projectId,
      runId: params.runId,
      source: params.source,
      pool: params.pool ?? "all",
    };

    // 1. Snapshot accepted policy/config/promotions; claim the run idempotently.
    const snapshot = await step.do(
      "snapshot-and-claim",
      { retries: { limit: 3, delay: "5 seconds" } },
      async () => {
        const claim = await claimAdaptiveRun({ ...base, nowMs: Date.now() });
        const result: SnapshotStepResult = {
          status: claim.status,
          pool: claim.pool,
          config: claim.config,
          configHash: claim.configHash,
          policyVersion: claim.policyVersion,
          policyHash: claim.policyHash,
          policyDocumentText: claim.policyDocumentText,
          promotedAliases: claim.promotedAliases,
          allowlist: claim.allowlist,
          windowStart: claim.windowStart,
          windowEnd: claim.windowEnd,
          runState: claim.runState,
          storedDecision: claim.storedDecision,
        };
        return result;
      },
    );
    if (snapshot.status !== "claimed" && snapshot.status !== "already_claimed") {
      return snapshot;
    }
    const claim: ClaimResult = {
      status: snapshot.status,
      pool: snapshot.pool,
      config: snapshot.config,
      configHash: snapshot.configHash,
      policyVersion: snapshot.policyVersion,
      policyHash: snapshot.policyHash,
      policyDocumentText: snapshot.policyDocumentText,
      promotedAliases: snapshot.promotedAliases,
      allowlist: snapshot.allowlist,
      windowStart: snapshot.windowStart,
      windowEnd: snapshot.windowEnd,
      runState: snapshot.runState,
      storedDecision: snapshot.storedDecision,
    };
    if (
      snapshot.status === "already_claimed" &&
      snapshot.runState !== null &&
      snapshot.runState !== "running" &&
      snapshot.storedDecision !== null
    ) {
      return { decision: snapshot.storedDecision, materialized: false };
    }

    // 2. Load bounded evidence pages with the deterministic split.
    try {
    const evidence = await step.do(
      "load-evidence",
      { retries: { limit: 3, delay: "5 seconds" } },
      async (): Promise<EvidenceStepResult> => {
        const loaded = await loadEvidenceForRun({ ...base, nowMs: Date.now() }, claim);
        return { ...loaded.summary, ok: true };
      },
    );

    // 3. Fit conservative segment utilities.
    const fit = await step.do(
      "fit",
      { retries: { limit: 3, delay: "5 seconds" } },
      async (): Promise<FitStepResult> => {
        const { store: s, derivationKey, projectId, nowMs } = { ...base, store: store(), nowMs: Date.now() };
        const { samples } = await loadEvidenceForRun(
          { store: s, derivationKey, projectId, runId: params.runId, source: params.source, pool: snapshot.pool, nowMs },
          claim,
        );
        const result = fitEvidence(
          samples,
          claim,
          policyEligibleAliases(claim.policyDocumentText ?? "", claim.allowlist),
        );
        return { ...result.summary, ok: true };
      },
    );

    // 4. Evaluate holdout quality non-inferiority, errors, latency, cost.
    const holdout = await step.do(
      "evaluate-holdout",
      { retries: { limit: 3, delay: "5 seconds" } },
      async (): Promise<HoldoutStepResult> => {
        const { store: s, derivationKey, projectId, nowMs } = { ...base, store: store(), nowMs: Date.now() };
        const { samples } = await loadEvidenceForRun(
          { store: s, derivationKey, projectId, runId: params.runId, source: params.source, pool: snapshot.pool, nowMs },
          claim,
        );
        const { gate } = evaluateEvidence(samples, claim);
        return { ok: true, gateSummary: gateEvidence(gate, [], evidence) };
      },
    );

    // 5. The >= 20% cost-per-success reduction requirement.
    const gated = await step.do(
      "gate",
      { retries: { limit: 3, delay: "5 seconds" } },
      async (): Promise<HoldoutStepResult> => {
        const { store: s, derivationKey, projectId, nowMs } = { ...base, store: store(), nowMs: Date.now() };
        const { samples } = await loadEvidenceForRun(
          { store: s, derivationKey, projectId, runId: params.runId, source: params.source, pool: snapshot.pool, nowMs },
          claim,
        );
        const { drafts } = fitEvidence(
          samples,
          claim,
          policyEligibleAliases(claim.policyDocumentText ?? "", claim.allowlist),
        );
        const { gate } = evaluateEvidence(samples, claim);
        return { ok: true, gateSummary: gateEvidence(gate, drafts, evidence) };
      },
    );

    // 6. Materialize the immutable candidate run + segment routes.
    return await step.do(
      "materialize",
      { retries: { limit: 3, delay: "5 seconds" } },
      async (): Promise<MaterializeStepResult> => {
        const { store: s, derivationKey, projectId, nowMs } = { ...base, store: store(), nowMs: Date.now() };
        const { samples, summary } = await loadEvidenceForRun(
          { store: s, derivationKey, projectId, runId: params.runId, source: params.source, pool: snapshot.pool, nowMs },
          claim,
        );
        const { drafts } = fitEvidence(
          samples,
          claim,
          policyEligibleAliases(claim.policyDocumentText ?? "", claim.allowlist),
        );
        const gateSummary = gated.gateSummary;
        void holdout;
        void fit;
        const result = await materializeAdaptiveRun(
          { store: s, derivationKey, projectId, runId: params.runId, source: params.source, pool: snapshot.pool, nowMs },
          claim,
          samples,
          drafts,
          gateSummary,
          summary,
        );
        return { decision: result.decision, materialized: result.materialized };
      },
    );
    } catch {
      await step.do(
        "mark-failed",
        { retries: { limit: 3, delay: "5 seconds" } },
        async () => {
          await store().failRun(
            params.projectId,
            params.runId,
            "workflow_step_failed",
            Date.now(),
          );
          return { failed: true };
        },
      );
      throw new Error("adaptive workflow step failed");
    }
  }
}

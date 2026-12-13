/**
 * Scheduled guardrail sweep (ADR-0010 D5): evaluate every running
 * experiment; automated stops are conditional audited transactions.
 * Failures are observed and logged metadata-only — they never break the
 * Stage-3 retention work that shares the scheduled handler.
 */
import type { AppEnv } from "../config";
import {
  D1ExperimentStore,
  type ExperimentStore,
  type RunningExperimentRef,
} from "./store";
import { evaluateExperimentGuardrails } from "./guardrails";

export const GUARDRAIL_SWEEP_BATCH = 25;

export interface SweepResult {
  evaluated: number;
  stopped: number;
  failed: number;
}

export async function runGuardrailSweep(
  env: AppEnv,
  nowMs: number = Date.now(),
  store: ExperimentStore = new D1ExperimentStore(env.DB),
): Promise<SweepResult> {
  let evaluated = 0;
  let stopped = 0;
  let failed = 0;
  let cursor: RunningExperimentRef | undefined;

  for (;;) {
    let page: RunningExperimentRef[];
    try {
      page = await store.listRunningPage(GUARDRAIL_SWEEP_BATCH, cursor);
    } catch {
      failed += 1;
      break;
    }
    for (const item of page) {
      try {
        const evaluation = await evaluateExperimentGuardrails(store, item.id, nowMs);
        evaluated += 1;
        if (evaluation.stopped) stopped += 1;
      } catch {
        failed += 1;
      }
    }
    if (page.length < GUARDRAIL_SWEEP_BATCH) break;
    cursor = page[page.length - 1];
  }
  return { evaluated, stopped, failed };
}

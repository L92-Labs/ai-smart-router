/**
 * Total-cost ledger for adaptive routing (Stage 5, ADR-0011 D4).
 *
 * Everything is integer micro-USD. The ledger includes every attempted
 * primary/retry/fallback expected inference cost, the cache hit/miss
 * effect when known (zero when unmeasured — the router never claims a
 * gateway hit without a verified response contract), classifier cost
 * (zero while the classifier is disabled), allocated shadow cost when the
 * Stage-3 producer actually enqueues, and validation overhead (CPU-only,
 * zero until a billable validator exists). Reported figures describe
 * "total cost" and "cost per successful outcome" — never a claim of
 * "lowest cost" outside the measured promotion gate.
 */
import { CLASSIFIER_MICROUSD_WHEN_DISABLED } from "./classifier";

export interface CostLedger {
  schema: 1;
  /** Expected cost of the primary (first-attempted) candidate. */
  primaryMicrousd: number;
  /** Sum of expected costs of additional retry/fallback attempts. */
  retriesFallbacksMicrousd: number;
  /** Cache hit/miss effect when known; 0 when unmeasured. */
  cacheDeltaMicrousd: number;
  /** Classifier cost; 0 while the classifier is disabled. */
  classifierMicrousd: number;
  /** Allocated shadow cost when the Stage-3 producer enqueued for this request. */
  shadowAllocMicrousd: number;
  /** Validation overhead; 0 while validation is CPU-only. */
  validationMicrousd: number;
}

export const COST_LEDGER_SCHEMA = 1;
export const COST_LEDGER_MAX_MICROUSD = 1_000_000_000;

function boundedMicrousd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(COST_LEDGER_MAX_MICROUSD, Math.round(value));
}

/** Build a ledger from raw components; total is derived, never stored raw. */
export function buildCostLedger(input: {
  primaryMicrousd: number;
  retriesFallbacksMicrousd?: number;
  cacheDeltaMicrousd?: number;
  classifierMicrousd?: number;
  shadowAllocMicrousd?: number;
  validationMicrousd?: number;
}): CostLedger {
  return {
    schema: COST_LEDGER_SCHEMA,
    primaryMicrousd: boundedMicrousd(input.primaryMicrousd),
    retriesFallbacksMicrousd: boundedMicrousd(input.retriesFallbacksMicrousd ?? 0),
    // Cache effect is only ever recorded when the gateway contract
    // verifies it; today it is always unknown => 0.
    cacheDeltaMicrousd: boundedMicrousd(input.cacheDeltaMicrousd ?? 0),
    classifierMicrousd:
      input.classifierMicrousd === undefined
        ? CLASSIFIER_MICROUSD_WHEN_DISABLED
        : boundedMicrousd(input.classifierMicrousd),
    shadowAllocMicrousd: boundedMicrousd(input.shadowAllocMicrousd ?? 0),
    validationMicrousd: boundedMicrousd(input.validationMicrousd ?? 0),
  };
}

/** Total micro-USD of a ledger (saturating, deterministic). */
export function ledgerTotalMicrousd(ledger: CostLedger): number {
  const total =
    ledger.primaryMicrousd +
    ledger.retriesFallbacksMicrousd +
    ledger.cacheDeltaMicrousd +
    ledger.classifierMicrousd +
    ledger.shadowAllocMicrousd +
    ledger.validationMicrousd;
  return Math.min(COST_LEDGER_MAX_MICROUSD, total);
}

/** Convert a USD estimate to integer micro-USD (ceil, never negative). */
export function usdToMicrousd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.min(COST_LEDGER_MAX_MICROUSD, Math.ceil(usd * 1_000_000));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strict parse of a stored ledger JSON; null on any malformed shape. */
export function parseCostLedger(text: string): CostLedger | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema !== COST_LEDGER_SCHEMA) return null;
  const ledger = buildCostLedger({
    primaryMicrousd: Number(parsed.primaryMicrousd),
    retriesFallbacksMicrousd: Number(parsed.retriesFallbacksMicrousd),
    cacheDeltaMicrousd: Number(parsed.cacheDeltaMicrousd),
    classifierMicrousd: Number(parsed.classifierMicrousd),
    shadowAllocMicrousd: Number(parsed.shadowAllocMicrousd),
    validationMicrousd: Number(parsed.validationMicrousd),
  });
  if (
    !Number.isInteger(parsed.primaryMicrousd) ||
    !Number.isInteger(parsed.retriesFallbacksMicrousd) ||
    !Number.isInteger(parsed.cacheDeltaMicrousd) ||
    !Number.isInteger(parsed.classifierMicrousd) ||
    !Number.isInteger(parsed.shadowAllocMicrousd) ||
    !Number.isInteger(parsed.validationMicrousd)
  ) {
    return null;
  }
  return ledger;
}

/** Canonical serialization for storage (bounded, deterministic). */
export function serializeCostLedger(ledger: CostLedger): string {
  return JSON.stringify(ledger);
}

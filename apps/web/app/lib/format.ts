/** Display formatters for console numbers, times, and request outcomes. */
import type { ActivityRow } from "./console-types";

export function activityCost(row: ActivityRow): number {
  return row.actualMicrousd ?? row.estimatedMicrousd;
}

export function formatCost(microusd: number): string {
  if (microusd === 0) return "$0.00";
  const usd = microusd / 1_000_000;
  return usd < 0.01 ? `$${usd.toFixed(6)}` : `$${usd.toFixed(4)}`;
}

export function formatUsd(value: number | null): string {
  return value === null ? "—" : `$${value.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s` : `${ms}ms`;
}

export function formatTime(ts: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(ts));
}

export function outcomeLabel(row: ActivityRow): "success" | "error" | "cancelled" {
  if (row.streamOutcome === "cancelled") return "cancelled";
  return row.status < 400 && row.errorCode === null ? "success" : "error";
}

/** A request that did not complete successfully: failed upstream or cancelled by the caller. */
export function isProblem(row: ActivityRow): boolean {
  return outcomeLabel(row) !== "success";
}

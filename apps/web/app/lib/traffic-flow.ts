/**
 * Traffic-flow graph for the Overview map: API key → routing mode → model →
 * provider lane. Pure; derived only from activity rows the console already
 * loads, so the map never claims more than the ledger recorded.
 */
import type { ActivityRow } from "./console-types";
import { isProblem } from "./format";

export const FLOW_COLUMNS = ["key", "mode", "model", "lane"] as const;
export type FlowColumn = (typeof FLOW_COLUMNS)[number];

export interface FlowNode {
  id: string;
  column: FlowColumn;
  label: string;
  count: number;
  errors: number;
  /** True when this node folds several low-traffic values together. */
  other: boolean;
}

export interface FlowEdge {
  from: string;
  to: string;
  count: number;
  errors: number;
}

export interface TrafficFlow {
  columns: Record<FlowColumn, FlowNode[]>;
  edges: FlowEdge[];
  total: number;
}

const LANE_LABELS: Record<string, string> = {
  openrouter: "OpenRouter",
  openai: "OpenAI direct",
  anthropic: "Anthropic direct",
  zai: "Z.AI Coding Plan",
  mistral: "Mistral platform",
};

export function laneOf(row: ActivityRow): string {
  const last = row.attemptTimeline?.at(-1);
  return last?.lane ?? "openrouter";
}

export function laneLabel(lane: string): string {
  return LANE_LABELS[lane] ?? lane;
}

/** Routing mode as operators name it; rows without a mode were pinned by the caller. */
export function modeOf(row: ActivityRow): string {
  return row.mode ?? "pinned";
}

function valueOf(row: ActivityRow, column: FlowColumn): string {
  if (column === "key") return row.keyPseudonym.slice(0, 8);
  if (column === "mode") return modeOf(row);
  if (column === "model") return row.modelAlias;
  return laneOf(row);
}

function labelOf(column: FlowColumn, value: string): string {
  if (column === "key") return `key ${value}`;
  if (column === "lane") return laneLabel(value);
  return value;
}

export function nodeId(column: FlowColumn, value: string): string {
  return `${column}:${value}`;
}

/**
 * Builds the graph. Each column keeps its `maxPerColumn - 1` busiest values
 * and folds the rest into one "N more" node so the map stays readable.
 */
export function buildTrafficFlow(rows: readonly ActivityRow[], maxPerColumn = 5): TrafficFlow {
  const kept = {} as Record<FlowColumn, Set<string>>;
  const columns = {} as Record<FlowColumn, FlowNode[]>;
  for (const column of FLOW_COLUMNS) {
    const tally = new Map<string, { count: number; errors: number }>();
    for (const row of rows) {
      const value = valueOf(row, column);
      const entry = tally.get(value) ?? { count: 0, errors: 0 };
      entry.count += 1;
      if (isProblem(row)) entry.errors += 1;
      tally.set(value, entry);
    }
    const sorted = [...tally.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
    const head = sorted.length > maxPerColumn ? sorted.slice(0, maxPerColumn - 1) : sorted;
    const tail = sorted.slice(head.length);
    kept[column] = new Set(head.map(([value]) => value));
    columns[column] = head.map(([value, entry]) => ({ id: nodeId(column, value), column, label: labelOf(column, value), count: entry.count, errors: entry.errors, other: false }));
    if (tail.length > 0) {
      columns[column].push({
        id: nodeId(column, "*other"),
        column,
        label: `${tail.length} more`,
        count: tail.reduce((sum, [, entry]) => sum + entry.count, 0),
        errors: tail.reduce((sum, [, entry]) => sum + entry.errors, 0),
        other: true,
      });
    }
  }
  const resolve = (row: ActivityRow, column: FlowColumn): string => {
    const value = valueOf(row, column);
    return nodeId(column, kept[column].has(value) ? value : "*other");
  };
  const edges = new Map<string, FlowEdge>();
  for (const row of rows) {
    const failed = isProblem(row);
    for (let index = 0; index < FLOW_COLUMNS.length - 1; index += 1) {
      const from = resolve(row, FLOW_COLUMNS[index]);
      const to = resolve(row, FLOW_COLUMNS[index + 1]);
      const key = edgeKey(from, to);
      const edge = edges.get(key) ?? { from, to, count: 0, errors: 0 };
      edge.count += 1;
      if (failed) edge.errors += 1;
      edges.set(key, edge);
    }
  }
  return { columns, edges: [...edges.values()], total: rows.length };
}

/** Nodes and edges on recorded paths that pass through `selected`. */
export function highlightFor(rows: readonly ActivityRow[], selected: string, maxPerColumn = 5): { nodes: Set<string>; edges: Set<string> } {
  const flow = buildTrafficFlow(rows, maxPerColumn);
  const kept = new Map<FlowColumn, Set<string>>(FLOW_COLUMNS.map((column) => [column, new Set(flow.columns[column].map((node) => node.id))]));
  const nodes = new Set<string>();
  const edges = new Set<string>();
  for (const row of rows) {
    const path = FLOW_COLUMNS.map((column) => {
      const id = nodeId(column, valueOf(row, column));
      return kept.get(column)?.has(id) === true ? id : nodeId(column, "*other");
    });
    if (!path.includes(selected)) continue;
    path.forEach((id, index) => {
      nodes.add(id);
      if (index > 0) edges.add(edgeKey(path[index - 1], id));
    });
  }
  return { nodes, edges };
}

export function edgeKey(from: string, to: string): string {
  return `${from}>${to}`;
}

"use client";

import { useMemo, useState } from "react";
import type { ActivityRow } from "../lib/console-types";
import { buildTrafficFlow, edgeKey, FLOW_COLUMNS, highlightFor, type FlowColumn, type FlowNode } from "../lib/traffic-flow";

const COLUMN_TITLES: Record<FlowColumn, string> = { key: "API key", mode: "Routing mode", model: "Model", lane: "Provider lane" };
const COLUMN_LEFT = [0, 27, 54, 81];
const NODE_WIDTH = 19;
const NODE_HEIGHT = 58;
const NODE_GAP = 20;
const HEAD = 30;

function nodeTop(index: number): number {
  return HEAD + index * (NODE_HEIGHT + NODE_GAP);
}

/**
 * Request paths through the router, drawn from the loaded activity rows.
 * Line width tracks request count; red marks paths that ended in failure.
 * Selecting a box highlights every recorded path through it.
 */
export function TrafficFlowMap({ rows }: { rows: readonly ActivityRow[] }) {
  const flow = useMemo(() => buildTrafficFlow(rows), [rows]);
  const [chosen, setSelected] = useState<string | null>(null);
  // A refresh can fold or drop the chosen box; ignore a selection that no longer exists.
  const selected = chosen !== null && FLOW_COLUMNS.some((column) => flow.columns[column].some((node) => node.id === chosen)) ? chosen : null;
  const highlight = useMemo(() => (selected === null ? null : highlightFor(rows, selected)), [rows, selected]);
  const position = new Map<string, { column: number; index: number }>();
  FLOW_COLUMNS.forEach((column, columnIndex) => flow.columns[column].forEach((node, index) => position.set(node.id, { column: columnIndex, index })));
  const tallest = Math.max(1, ...FLOW_COLUMNS.map((column) => flow.columns[column].length));
  const height = nodeTop(tallest) - NODE_GAP + 4;
  const maxEdge = Math.max(1, ...flow.edges.map((edge) => edge.count));

  if (flow.total === 0) {
    return <p className="flow-empty">No requests in the loaded window, so there is no traffic to draw yet.</p>;
  }

  return (
    <div className="flow-scroll">
    <div className="flow-map" style={{ height }}>
      <svg className="flow-wires" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" aria-hidden="true">
        {flow.edges.map((edge) => {
          const from = position.get(edge.from);
          const to = position.get(edge.to);
          if (from === undefined || to === undefined) return null;
          const x1 = COLUMN_LEFT[from.column] + NODE_WIDTH;
          const x2 = COLUMN_LEFT[to.column];
          const y1 = nodeTop(from.index) + NODE_HEIGHT / 2;
          const y2 = nodeTop(to.index) + NODE_HEIGHT / 2;
          const mid = (x1 + x2) / 2;
          const on = highlight === null || highlight.edges.has(edgeKey(edge.from, edge.to));
          const tone = edge.errors > 0 ? "error" : "ok";
          return (
            <path
              key={edgeKey(edge.from, edge.to)}
              className={`flow-wire ${tone}${on ? "" : " dim"}`}
              d={`M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`}
              strokeWidth={1.25 + 5 * Math.sqrt(edge.count / maxEdge)}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
      </svg>
      {FLOW_COLUMNS.map((column, columnIndex) => (
        <div key={column} className="flow-column" style={{ left: `${COLUMN_LEFT[columnIndex]}%`, width: `${NODE_WIDTH}%` }}>
          <p className="flow-column-title">{COLUMN_TITLES[column]}</p>
          {flow.columns[column].map((node, index) => (
            <FlowBox
              key={node.id}
              node={node}
              top={nodeTop(index)}
              selected={selected === node.id}
              dim={highlight !== null && !highlight.nodes.has(node.id)}
              onToggle={() => setSelected((current) => (current === node.id ? null : node.id))}
            />
          ))}
        </div>
      ))}
    </div>
    </div>
  );
}

function FlowBox({ node, top, selected, dim, onToggle }: { node: FlowNode; top: number; selected: boolean; dim: boolean; onToggle: () => void }) {
  const mono = node.column === "key" || node.column === "model";
  const summary = `${node.label}: ${node.count} request${node.count === 1 ? "" : "s"}${node.errors > 0 ? `, ${node.errors} failed` : ""}`;
  return (
    <button
      type="button"
      className={`flow-node${node.errors > 0 ? " error" : ""}${selected ? " selected" : ""}${dim ? " dim" : ""}`}
      style={{ top, height: NODE_HEIGHT }}
      aria-pressed={selected}
      aria-label={`${summary}. ${selected ? "Clear highlight" : "Highlight its paths"}`}
      onClick={onToggle}
    >
      <span className={`flow-node-label${mono ? " mono" : ""}`}>{node.label}</span>
      <span className="flow-node-meta ctl-nums">
        <span className={node.errors > 0 ? "flow-node-errors" : undefined}>{node.errors > 0 ? `${node.errors} failed` : "all ok"}</span>
        <span>{node.count}</span>
      </span>
    </button>
  );
}

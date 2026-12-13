"use client";

import type { ActivityRow, CatalogStatusResponse, CreditsStatus, ExperimentRow, GuardrailStatus } from "../lib/console-types";
import { deriveAttention, type AttentionTarget } from "../lib/attention";
import { activityCost, formatCost, formatDuration, formatUsd, isProblem, outcomeLabel } from "../lib/format";
import { buildWalletRows, routerSpendByLane } from "../lib/provider-wallets";
import { laneLabel, laneOf, modeOf } from "../lib/traffic-flow";
import { TrafficFlowMap } from "./traffic-flow-map";
import { RouterIcon } from "./router-icon";

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function clockTime(ts: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(ts));
}

function whyThisModel(row: ActivityRow): string {
  const mode = modeOf(row);
  if (mode === "pinned") return "pinned by caller";
  const score = row.complexityScore === null ? "" : ` (${row.complexityScore.toFixed(2)})`;
  return `${mode} · ${row.taskSubtype ?? row.taskClass ?? "task"}${score}`;
}

export function Overview({
  activity,
  catalog,
  credits,
  guardrail,
  runningExperiment,
  onNavigate,
}: {
  activity: ActivityRow[];
  catalog: CatalogStatusResponse | null;
  credits: CreditsStatus | null;
  guardrail: GuardrailStatus | null;
  runningExperiment: ExperimentRow | null;
  onNavigate: (target: AttentionTarget) => void;
}) {
  const failed = activity.filter((row) => outcomeLabel(row) === "error").length;
  const cancelled = activity.filter((row) => outcomeLabel(row) === "cancelled").length;
  const fellBack = activity.filter((row) => row.fallbackCount > 0).length;
  const durations = activity.map((row) => row.durationMs);
  const p50 = percentile(durations, 50);
  const p95 = percentile(durations, 95);
  const spend = activity.reduce((sum, row) => sum + activityCost(row), 0);
  const remaining = credits?.openrouter?.remainingUsd ?? null;
  const attention = deriveAttention({ activity, catalog, credits, guardrail, runningExperiment });
  const wallets = buildWalletRows(credits);
  const laneSpend = routerSpendByLane(activity);

  return (
    <div className="page-stack">
      <section className="console-card" aria-labelledby="flow-heading">
        <header className="console-card-head">
          <h2 id="flow-heading" className="ctl-h2">Traffic flow</h2>
          <span className="console-hint">Latest {activity.length} requests · line width = requests · select a box to trace its paths</span>
        </header>
        <dl className="kpi-strip ctl-nums" aria-label="Summary of the latest requests">
          <div><dt>Requests</dt><dd>{activity.length}</dd><small>latest records loaded</small></div>
          <div><dt>Success rate</dt><dd>{activity.length === 0 ? "—" : `${(((activity.length - failed - cancelled) / activity.length) * 100).toFixed(1)}%`}</dd><small>{failed} failed{cancelled > 0 ? ` · ${cancelled} cancelled` : ""} · {fellBack} fell back</small></div>
          <div><dt>p50 latency</dt><dd>{p50 === null ? "—" : formatDuration(p50)}</dd><small>p95 {p95 === null ? "—" : formatDuration(p95)}</small></div>
          <div><dt>Spend</dt><dd>{formatCost(spend)}</dd><small>{remaining === null ? "OpenRouter credit unknown" : `${formatUsd(remaining)} OpenRouter credit left`}</small></div>
        </dl>
        <TrafficFlowMap rows={activity} />
      </section>

      <section className="console-card" aria-labelledby="attention-heading">
        <header className="console-card-head">
          <h2 id="attention-heading" className="ctl-h2">Needs attention</h2>
          <span className="console-count ctl-nums">{attention.length}</span>
        </header>
        {attention.length === 0 ? (
          <p className="attention-clear"><RouterIcon name="check" size={16} />{credits === null || catalog === null ? "No failures or fallbacks. Credit or catalog status could not be loaded, so those checks did not run." : "Nothing needs a decision. Failures, fallbacks, credit, and catalog checks are all clear."}</p>
        ) : (
          <ul className="attention-list">
            {attention.map((item) => (
              <li key={item.id} className={`attention-item ${item.tone}`}>
                <span className="attention-dot" aria-hidden="true" />
                <div className="attention-text"><strong>{item.title}</strong><span>{item.detail}</span></div>
                <div className="attention-actions">
                  {item.actions.map((action) => <button key={action.label} type="button" className="btn btn-small" onClick={() => onNavigate(action.target)}>{action.label}</button>)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="console-card" aria-labelledby="wallets-heading">
        <header className="console-card-head">
          <h2 id="wallets-heading" className="ctl-h2">Provider wallets</h2>
          <button type="button" className="text-button" onClick={() => onNavigate({ kind: "settings", tab: "providers" })}>Providers →</button>
        </header>
        <div className="table-scroll">
          <table className="ctl-table console-table">
            <caption className="sr-only">Live quota and spend per provider lane</caption>
            <thead>
              <tr>
                <th scope="col">Lane</th>
                <th scope="col">Status</th>
                <th scope="col">Vendor quota</th>
                <th scope="col" className="num">Router window</th>
              </tr>
            </thead>
            <tbody className="ctl-nums">
              {wallets.map((row) => {
                const observed = laneSpend[row.id];
                return (
                  <tr key={row.id} className={row.tone === "exhausted" || row.tone === "missing" ? "row-error" : undefined}>
                    <th scope="row">{row.label}<small className="muted">{row.detail}</small></th>
                    <td><span className={`status-chip ${row.tone === "ok" ? "success" : row.tone === "low" ? "cancelled" : "error"}`}><span aria-hidden="true" />{row.tone}</span></td>
                    <td>{row.primary}<small className="muted">{row.secondary}</small></td>
                    <td className="num">{observed === undefined ? "—" : formatCost(observed.spendUsd)}<small>{observed === undefined ? "no traffic" : `${observed.requests} req`}</small></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="console-card" aria-labelledby="latest-heading">
        <header className="console-card-head">
          <h2 id="latest-heading" className="ctl-h2">Latest requests</h2>
          <button type="button" className="text-button" onClick={() => onNavigate({ kind: "requests", view: "requests" })}>All requests →</button>
        </header>
        {activity.length === 0 ? (
          <p className="attention-clear">No routed requests yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="ctl-table console-table">
              <caption className="sr-only">Latest routed requests</caption>
              <thead><tr><th scope="col">Time</th><th scope="col">Model</th><th scope="col">Why this model</th><th scope="col">Lane</th><th scope="col" className="num">Latency</th><th scope="col" className="num">Cost</th><th scope="col">Status</th></tr></thead>
              <tbody className="ctl-nums">
                {activity.slice(0, 8).map((row) => {
                  const ok = !isProblem(row);
                  return (
                    <tr key={row.id} className={ok ? undefined : "row-error"}>
                      <th scope="row"><button type="button" className="row-open" onClick={() => onNavigate({ kind: "request", requestId: row.id })} aria-label={`Open request at ${clockTime(row.createdAt)}`}>{clockTime(row.createdAt)}</button></th>
                      <td className="mono">{row.modelAlias}</td>
                      <td className="muted">{whyThisModel(row)}</td>
                      <td className="muted">{laneLabel(laneOf(row))}</td>
                      <td className="num">{formatDuration(row.durationMs)}</td>
                      <td className="num">{ok ? formatCost(activityCost(row)) : "—"}</td>
                      <td><span className={`status-chip ${outcomeLabel(row)}`}><span aria-hidden="true" />{outcomeLabel(row) === "cancelled" ? "cancelled" : row.upstreamStatus ?? row.status}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Resolved ending: the two steps an operator takes after reading the page. */}
      <section className="console-close" aria-labelledby="console-close-heading">
        <div>
          <h2 id="console-close-heading" className="ctl-h2">Route a message from here.</h2>
          <p>The Playground chats with the live router and shows the model, lane and policy behind every reply.</p>
        </div>
        <div className="console-close-actions">
          <button type="button" className="btn btn-primary" onClick={() => onNavigate({ kind: "playground" })}>Open Playground</button>
          <button type="button" className="btn" onClick={() => onNavigate({ kind: "settings", tab: "connect" })}>Connect an agent</button>
        </div>
      </section>
    </div>
  );
}

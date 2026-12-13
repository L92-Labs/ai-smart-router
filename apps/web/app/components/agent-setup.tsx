"use client";

import { useMemo, useState } from "react";
import { RouterIcon } from "./router-icon";
import { AGENT_CLIENTS, agentPreset, type AgentClient, type AgentMode } from "../lib/agent-setup";

const CLIENT_LABELS: Record<AgentClient, string> = {
  prompt: "Agent prompt",
  skill: "SKILL.md",
  opencode: "OpenCode",
  codex: "Codex",
  zed: "Zed",
  cursor: "Cursor",
  "claude-code": "Claude Code",
};

export function AgentSetup({ apiBase, onOpenKeys }: { apiBase: string; onOpenKeys: () => void }) {
  const [client, setClient] = useState<AgentClient>("prompt");
  const [mode, setMode] = useState<AgentMode>("balance");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "error">("idle");
  const preset = useMemo(() => agentPreset(client, `${apiBase}/v1`, mode), [apiBase, client, mode]);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(preset.content);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("error");
    }
  }

  return (
    <div className="agent-setup">
      <header className="settings-pane-header">
        <p className="eyebrow">Connect in minutes</p>
        <h3>Give any compatible agent one smart model.</h3>
        <p>Choose a client, copy its safe configuration, and use <code>auto</code> instead of maintaining model logic in every project.</p>
      </header>

      <ol className="setup-steps">
        <li><span>1</span><div><strong>Create an inference key</strong><small>Keys are shown once and never inserted into generated files.</small></div><button type="button" className="text-button" onClick={onOpenKeys}>Open API keys</button></li>
        <li><span>2</span><div><strong>Store it locally</strong><small><code>SMART_ROUTER_API_KEY</code> stays in the agent process environment.</small></div></li>
        <li><span>3</span><div><strong>Copy the preset</strong><small>Start with Balance. Change posture only when the workload requires it.</small></div></li>
      </ol>

      <div className="agent-config-controls">
        <div className="ctl-field">
          <label htmlFor="agent-client">Agent or format</label>
          <select id="agent-client" value={client} onChange={(event) => { setClient(event.target.value as AgentClient); setCopyStatus("idle"); }}>
            {AGENT_CLIENTS.map((item) => <option key={item} value={item}>{CLIENT_LABELS[item]}</option>)}
          </select>
        </div>
        <fieldset className="agent-mode-picker">
          <legend>Default posture</legend>
          {(["cost", "balance", "intelligence"] as const).map((item) => <label key={item} htmlFor={`agent-mode-${item}`}><input id={`agent-mode-${item}`} type="radio" name="agent-mode" checked={mode === item} onChange={() => { setMode(item); setCopyStatus("idle"); }} /><span>{item}</span></label>)}
        </fieldset>
      </div>

      <section className="agent-preset" aria-live="polite">
        <div className="agent-preset-header">
          <div><span className={`support-badge ${preset.support}`}>{preset.support === "native" ? "Ready" : preset.support === "guided" ? "Guided setup" : "Not native yet"}</span><h4>{preset.title}</h4><p>{preset.note}</p></div>
          <span className="file-badge">{preset.format}</span>
        </div>
        <pre><code>{preset.content}</code></pre>
        <div className="agent-preset-actions">
          <button type="button" className="btn btn-primary btn-with-icon" onClick={() => void copy()}><RouterIcon name={copyStatus === "copied" ? "check" : "copy"} size={16} />{copyStatus === "copied" ? "Copied" : "Copy setup"}</button>
          {client === "skill" && <a className="btn" href="/skills/ai-smart-router/SKILL.md" download>Download SKILL.md</a>}
          <small>Secret placeholder only. Paste the key into your environment, never this file.</small>
        </div>
        {copyStatus === "error" && <p className="ctl-error" role="alert">Clipboard access failed. Select the text and copy it manually.</p>}
      </section>
    </div>
  );
}

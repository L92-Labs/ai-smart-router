"use client";

/**
 * Console Playground: chat with the live router from the operator console.
 *
 * Auth follows every other console surface: requests go to the same-origin
 * dashboard Worker (`/api/projects/:id/...`), which verifies the Cloudflare
 * Access identity and forwards it to the private API service binding. The
 * browser never holds or sends an API key or Authorization header.
 */
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { parseChatMarkdown, type InlineNode } from "../lib/chat-markdown";
import {
  PLAYGROUND_POSTURES,
  buildPlaygroundRequest,
  createSseParser,
  describeTarget,
  groupModelsByPool,
  interpretCompletionJson,
  interpretStreamPayload,
  parseErrorResponse,
  parseModelsResponse,
  readRouterMeta,
  type PlaygroundCatalog,
  type PlaygroundError,
  type PlaygroundPosture,
  type PlaygroundTarget,
  type RouterResponseMeta,
  type StreamUsage,
} from "../lib/playground";
import { formatDuration } from "../lib/format";
import { RouterIcon } from "./router-icon";

export interface PlaygroundProfileOption {
  id: string;
  detail: string;
}

type Tier = PlaygroundTarget["kind"];
type TurnStatus = "streaming" | "done" | "stopped" | "error";

interface Turn {
  id: number;
  role: "user" | "assistant";
  content: string;
  status: TurnStatus;
  target?: string;
  profile?: string | null;
  meta?: RouterResponseMeta;
  error?: PlaygroundError;
  ttftMs?: number;
  totalMs?: number;
  finishReason?: string | null;
  usage?: StreamUsage | null;
}

const POSTURE_LABELS: Record<PlaygroundPosture, string> = { intelligence: "Intelligence", balance: "Balance", cost: "Cost" };
const TIER_LABELS: Record<Tier, { label: string; hint: string }> = {
  auto: { label: "Auto", hint: "Portable auto alias" },
  pool: { label: "Pool", hint: "Auto inside one family" },
  model: { label: "Model", hint: "Explicit catalog alias" },
};

export function Playground({
  dashboardProjectBase,
  profiles,
  defaultProfileId,
}: {
  dashboardProjectBase: string;
  /** Routing profiles already loaded by the console (custom + unshadowed built-ins); null = not available. */
  profiles: PlaygroundProfileOption[] | null;
  defaultProfileId: string | null;
}) {
  const [catalog, setCatalog] = useState<PlaygroundCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<PlaygroundError | null>(null);
  const [tier, setTier] = useState<Tier>("auto");
  const [posture, setPosture] = useState<PlaygroundPosture>("balance");
  const [pool, setPool] = useState("");
  const [alias, setAlias] = useState("");
  const [profile, setProfile] = useState("");
  const [system, setSystem] = useState("");
  const [temperature, setTemperature] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [draft, setDraft] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const transcriptRef = useRef<HTMLDivElement | null>(null);

  const applyCatalog = useCallback((result: CatalogResult | null): void => {
    if (result === null) return;
    if (!result.ok) {
      setCatalogError(result.error);
      return;
    }
    const parsed = result.catalog;
    setCatalogError(null);
    setCatalog(parsed);
    const firstPool = parsed.pools.find((item) => item.models.length > 0);
    setPool((current) => (current !== "" && parsed.pools.some((item) => item.id === current) ? current : firstPool?.id ?? ""));
    setAlias((current) => (current !== "" && parsed.models.includes(current) ? current : parsed.models[0] ?? ""));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchCatalog(dashboardProjectBase, controller.signal).then(applyCatalog);
    return () => controller.abort();
  }, [dashboardProjectBase, applyCatalog]);

  // Abort an in-flight stream when the Playground unmounts (tab switch).
  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const node = transcriptRef.current;
    if (node !== null) node.scrollTop = node.scrollHeight;
  }, [turns]);

  const target: PlaygroundTarget | null = tier === "auto"
    ? { kind: "auto", mode: posture }
    : tier === "pool"
      ? pool === "" ? null : { kind: "pool", pool, mode: posture }
      : alias === "" ? null : { kind: "model", alias };

  async function send(): Promise<void> {
    const text = draft.trim();
    if (text.length === 0 || streaming || target === null) return;
    const userTurn: Turn = { id: nextId.current++, role: "user", content: text, status: "done" };
    const assistantId = nextId.current++;
    const selectedProfile = profile === "" ? null : profile;
    const history = [...turns, userTurn].map((turn) => ({ role: turn.role, content: turn.content, failed: turn.status === "error" }));
    const parsedTemperature = temperature === "" ? undefined : Number(temperature);
    const parsedMaxTokens = maxTokens === "" ? undefined : Number(maxTokens);
    const body = buildPlaygroundRequest({ target, profile: selectedProfile, system, turns: history, temperature: parsedTemperature, maxTokens: parsedMaxTokens });

    setTurns((current) => [...current, userTurn, { id: assistantId, role: "assistant", content: "", status: "streaming", target: describeTarget(target), profile: selectedProfile }]);
    setDraft("");
    setStreaming(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await runChat(`${dashboardProjectBase}/chat/completions`, body, controller.signal, (patch) => {
        setTurns((current) => current.map((turn) => (turn.id === assistantId ? { ...turn, ...(typeof patch === "function" ? patch(turn) : patch) } : turn)));
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setStreaming(false);
    }
  }

  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void send();
  };

  const onComposerKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  const groups = catalog === null ? [] : groupModelsByPool(catalog);
  const defaultLabel = defaultProfileId === null ? "None (legacy routing)" : `Project default (${defaultProfileId})`;

  return (
    <div className="playground">
      <aside className="surface-card playground-config" aria-labelledby="playground-config-heading">
        <div className="section-heading"><div><p className="eyebrow">Request</p><h2 id="playground-config-heading" className="ctl-h2">Target</h2><p className="section-copy">Each message is a real <code>/v1/chat/completions</code> call billed to this project and recorded in Requests.</p></div></div>

        <fieldset className="playground-fieldset">
          <legend>Model</legend>
          <div className="playground-seg" role="radiogroup" aria-label="Model tier">
            {(Object.keys(TIER_LABELS) as Tier[]).map((item) => (
              <label key={item} className={tier === item ? "active" : undefined}>
                <input type="radio" name="playground-tier" id={`playground-tier-${item}`} value={item} checked={tier === item} onChange={() => setTier(item)} />
                <span>{TIER_LABELS[item].label}</span>
              </label>
            ))}
          </div>
          <small className="playground-hint">{TIER_LABELS[tier].hint}</small>
        </fieldset>

        {tier === "pool" && (
          <div className="ctl-field">
            <label htmlFor="playground-pool">Pool</label>
            <select id="playground-pool" value={pool} onChange={(event) => setPool(event.target.value)} disabled={catalog === null}>
              {catalog === null && <option value="">Loading pools…</option>}
              {catalog?.pools.map((item) => (
                <option key={item.id} value={item.id} disabled={item.models.length === 0}>
                  {item.label}{item.models.length === 0 ? " — no permitted models" : ` — ${item.models.length} models`}
                </option>
              ))}
            </select>
            {catalog !== null && pool !== "" && <small>{catalog.pools.find((item) => item.id === pool)?.models.join(" → ") ?? ""}</small>}
          </div>
        )}

        {tier === "model" && (
          <div className="ctl-field">
            <label htmlFor="playground-model">Model alias</label>
            <select id="playground-model" value={alias} onChange={(event) => setAlias(event.target.value)} disabled={catalog === null}>
              {catalog === null && <option value="">Loading models…</option>}
              {groups.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.models.map((item) => <option key={item} value={item}>{item}</option>)}
                </optgroup>
              ))}
            </select>
            <small>Explicit aliases skip posture scoring; fallbacks stay on this alias.</small>
          </div>
        )}

        {tier !== "model" && (
          <fieldset className="playground-fieldset">
            <legend>Posture <code>router.mode</code></legend>
            <div className="playground-seg" role="radiogroup" aria-label="Routing posture">
              {PLAYGROUND_POSTURES.map((item) => (
                <label key={item} className={posture === item ? "active" : undefined}>
                  <input type="radio" name="playground-posture" id={`playground-posture-${item}`} value={item} checked={posture === item} onChange={() => setPosture(item)} />
                  <span>{POSTURE_LABELS[item]}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {catalogError !== null && (
          <div className="playground-inline-error" role="alert">
            <ErrorLine error={catalogError} />
            <button type="button" className="text-button" onClick={() => { setCatalogError(null); void fetchCatalog(dashboardProjectBase).then(applyCatalog); }}>Retry</button>
          </div>
        )}

        <div className="ctl-field">
          <label htmlFor="playground-profile">Routing profile <code>router.profile</code></label>
          <select id="playground-profile" value={profile} onChange={(event) => setProfile(event.target.value)} disabled={profiles === null}>
            <option value="">{profiles === null ? "Profiles unavailable" : defaultLabel}</option>
            {profiles?.map((item) => <option key={item.id} value={item.id}>{item.id} — {item.detail}</option>)}
          </select>
          <small>{tier === "pool" && profile !== "" ? "The explicit pool overrides the profile's model pool; its provider order still applies." : "Picks model pool and provider order for this request."}</small>
        </div>

        <div className="ctl-field">
          <label htmlFor="playground-system">System prompt</label>
          <textarea id="playground-system" rows={4} value={system} maxLength={20000} placeholder="Optional" onChange={(event) => setSystem(event.target.value)} />
        </div>

        <details className="ctl-details playground-advanced">
          <summary>Sampling</summary>
          <div className="playground-advanced-grid">
            <div className="ctl-field">
              <label htmlFor="playground-temperature">Temperature</label>
              <input id="playground-temperature" type="number" min="0" max="2" step="0.1" inputMode="decimal" placeholder="Provider default" value={temperature} onChange={(event) => setTemperature(event.target.value)} />
            </div>
            <div className="ctl-field">
              <label htmlFor="playground-max-tokens">Max tokens</label>
              <input id="playground-max-tokens" type="number" min="1" max="1000000" step="1" inputMode="numeric" placeholder="Policy default" value={maxTokens} onChange={(event) => setMaxTokens(event.target.value)} />
            </div>
          </div>
        </details>
      </aside>

      <section className="surface-card playground-chat" aria-labelledby="playground-chat-heading">
        <div className="playground-chat-head">
          <h2 id="playground-chat-heading" className="ctl-h2">Conversation</h2>
          <span className="subtle-chip">{target === null ? "Pick a target" : describeTarget(target)}</span>
          <button type="button" className="btn btn-small" disabled={streaming || turns.length === 0} onClick={() => setTurns([])}>Clear</button>
        </div>

        <div className="playground-transcript" ref={transcriptRef} aria-live="polite" aria-busy={streaming}>
          {turns.length === 0 && (
            <div className="empty-state">
              <strong>Send a message to route it live</strong>
              <span>Router metadata — model, lane, pool, profile, policy, cache, and client-side timing — appears under every reply.</span>
            </div>
          )}
          {turns.map((turn) => (turn.role === "user" ? (
            <article key={turn.id} className="playground-msg user" aria-label="You">
              <div className="playground-msg-body"><p>{turn.content}</p></div>
            </article>
          ) : (
            <article key={turn.id} className={`playground-msg assistant ${turn.status}`} aria-label="Router reply">
              <div className="playground-msg-body">
                {turn.content.length > 0 ? <ChatMarkdown source={turn.content} /> : turn.status === "streaming" ? <p className="playground-pending">Routing…</p> : null}
                {turn.status === "stopped" && <p className="playground-note">Stopped by you.</p>}
                {turn.error !== undefined && <div className="playground-inline-error" role="alert"><ErrorLine error={turn.error} /></div>}
              </div>
              <TurnMeta turn={turn} />
            </article>
          )))}
        </div>

        <form className="playground-composer" onSubmit={onSubmit}>
          <label htmlFor="playground-input" className="sr-only">Message</label>
          <textarea id="playground-input" rows={3} value={draft} placeholder="Message the router — Enter to send, Shift+Enter for a new line" onChange={(event) => setDraft(event.target.value)} onKeyDown={onComposerKey} />
          <div className="playground-composer-actions">
            {streaming
              ? <button type="button" className="btn btn-danger" onClick={() => abortRef.current?.abort()}>Stop</button>
              : <button type="submit" className="btn btn-primary btn-with-icon" disabled={draft.trim().length === 0 || target === null}>Send <RouterIcon name="next" size={16} /></button>}
          </div>
        </form>
      </section>
    </div>
  );
}

type CatalogResult = { ok: true; catalog: PlaygroundCatalog } | { ok: false; error: PlaygroundError };

function networkError(error: unknown): PlaygroundError {
  return { status: null, code: "network_error", message: error instanceof Error ? error.message : "Network error", requestId: null };
}

/** `GET /v1/models` through the dashboard proxy; null when aborted. */
async function fetchCatalog(base: string, signal?: AbortSignal): Promise<CatalogResult | null> {
  try {
    const response = await fetch(`${base}/models`, { headers: { accept: "application/json" }, signal });
    if (!response.ok) {
      return { ok: false, error: parseErrorResponse(response.status, await response.text(), response.headers.get("x-router-request-id")) };
    }
    const parsed = parseModelsResponse(await response.json().catch(() => null));
    return parsed === null
      ? { ok: false, error: { status: response.status, code: "invalid_models_response", message: "The models endpoint returned an unexpected shape.", requestId: null } }
      : { ok: true, catalog: parsed };
  } catch (error) {
    return signal?.aborted === true ? null : { ok: false, error: networkError(error) };
  }
}

type TurnPatch = Partial<Turn> | ((turn: Turn) => Partial<Turn>);

/**
 * One streamed chat completion. Reports progress as turn patches: router
 * metadata on headers, content deltas, then a terminal status with
 * client-side TTFT/total timings. Never throws.
 */
async function runChat(url: string, body: unknown, signal: AbortSignal, patch: (update: TurnPatch) => void): Promise<void> {
  const started = performance.now();
  const clock: { firstTokenAt: number | null } = { firstTokenAt: null };
  const timings = (): Pick<Turn, "ttftMs" | "totalMs"> => ({
    ttftMs: clock.firstTokenAt === null ? undefined : clock.firstTokenAt - started,
    totalMs: performance.now() - started,
  });
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    });
    const meta = readRouterMeta(response.headers);
    if (!response.ok) {
      patch({ status: "error", meta, error: parseErrorResponse(response.status, await response.text(), meta.requestId), ...timings() });
      return;
    }
    patch({ meta });

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream") || response.body === null) {
      const completion = interpretCompletionJson(await response.json().catch(() => null));
      clock.firstTokenAt = performance.now();
      patch(completion === null
        ? { status: "error", error: { status: response.status, code: "invalid_response", message: "The router returned an unexpected response body.", requestId: meta.requestId }, ...timings() }
        : { status: "done", content: completion.content, finishReason: completion.finishReason, usage: completion.usage, ...timings() });
      return;
    }

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const parser = createSseParser();
    const outcome: { error: PlaygroundError | null } = { error: null };
    const apply = (payloads: string[]): boolean => {
      for (const payload of payloads) {
        const event = interpretStreamPayload(payload);
        if (event.kind === "done") return true;
        if (event.kind === "error") {
          outcome.error = { status: response.status, code: event.code, message: event.message, requestId: meta.requestId };
          return true;
        }
        if (event.kind === "delta") {
          if (event.content.length > 0 && clock.firstTokenAt === null) clock.firstTokenAt = performance.now();
          patch((turn) => ({
            content: turn.content + event.content,
            finishReason: event.finishReason ?? turn.finishReason ?? null,
            usage: event.usage ?? turn.usage ?? null,
          }));
        }
      }
      return false;
    };
    let finished = false;
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) {
        apply(parser.flush());
        break;
      }
      finished = apply(parser.push(value));
    }
    if (finished) await reader.cancel().catch(() => undefined);
    patch(outcome.error === null ? { status: "done", ...timings() } : { status: "error", error: outcome.error, ...timings() });
  } catch (error) {
    patch(signal.aborted ? { status: "stopped", ...timings() } : { status: "error", error: networkError(error), ...timings() });
  }
}

function ErrorLine({ error }: { error: PlaygroundError }) {
  return (
    <p className="playground-error-line">
      <code>{error.code}</code>
      {error.status !== null && <span className="ctl-nums">HTTP {error.status}</span>}
      <span>{error.message}</span>
      {error.requestId !== null && <span className="playground-mono">req {error.requestId}</span>}
    </p>
  );
}

function TurnMeta({ turn }: { turn: Turn }) {
  const meta = turn.meta;
  const items: Array<[string, string]> = [];
  if (meta?.model != null) items.push(["model", meta.model]);
  if (meta?.lane != null) items.push(["lane", meta.lane]);
  if (meta?.pool != null) items.push(["pool", meta.pool]);
  if (meta?.profile != null) items.push(["profile", meta.profile]);
  if (meta?.mode != null) items.push(["mode", meta.mode]);
  if (meta?.policyVersion != null) items.push(["policy", meta.policyVersion]);
  if (meta?.cacheStatus != null) items.push(["cache", meta.cacheStatus]);
  if (meta?.fallbackCount != null && meta.fallbackCount > 0) items.push(["fallbacks", String(meta.fallbackCount)]);
  if (turn.ttftMs !== undefined) items.push(["ttft", formatDuration(Math.round(turn.ttftMs))]);
  if (turn.totalMs !== undefined && turn.status !== "streaming") items.push(["total", formatDuration(Math.round(turn.totalMs))]);

  const details: Array<[string, string | null]> = [
    ["Requested", turn.target ?? null],
    ["Requested profile", turn.profile ?? null],
    ["Request id", meta?.requestId ?? null],
    ["Reason", meta?.reason ?? null],
    ["Task", meta === undefined || meta.task === null ? null : meta.taskSubtype === null ? meta.task : `${meta.task} / ${meta.taskSubtype}`],
    ["Complexity", meta === undefined || meta.complexity === null ? null : `${meta.complexity}${meta.complexityBand === null ? "" : ` · ${meta.complexityBand}`}`],
    ["Classifier", meta?.classifier ?? null],
    ["Experiment", meta?.experiment ?? null],
    ["Adaptive", meta?.adaptive ?? null],
    ["Jev", meta?.jev ?? null],
    ["Finish reason", turn.finishReason ?? null],
    ["Tokens in / out", turn.usage == null ? null : `${turn.usage.promptTokens ?? "—"} / ${turn.usage.completionTokens ?? "—"}`],
  ];
  const shown = details.filter((entry): entry is [string, string] => entry[1] !== null);
  if (items.length === 0 && shown.length === 0) return null;

  return (
    <footer className="playground-meta">
      <ul className="playground-meta-line ctl-nums" aria-label="Router metadata">
        {items.map(([key, value]) => <li key={key}><span>{key}</span> {value}</li>)}
      </ul>
      {shown.length > 0 && (
        <details>
          <summary>Routing details</summary>
          <dl className="playground-meta-grid">
            {shown.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
          </dl>
          <p className="playground-note">Timings are measured in this browser (through the dashboard proxy), not router clocks. Requests shows the server-side clocks.</p>
        </details>
      )}
    </footer>
  );
}

function Inline({ nodes }: { nodes: InlineNode[] }): ReactNode {
  return nodes.map((node, index) => {
    if (node.kind === "code") return <code key={index}>{node.text}</code>;
    if (node.kind === "strong") return <strong key={index}>{node.text}</strong>;
    return <Fragment key={index}>{node.text}</Fragment>;
  });
}

function ChatMarkdown({ source }: { source: string }) {
  const blocks = parseChatMarkdown(source);
  return (
    <>
      {blocks.map((block, index) => {
        if (block.kind === "code") {
          return <pre key={index} className="playground-code" data-lang={block.lang ?? undefined}><code>{block.text}</code></pre>;
        }
        if (block.kind === "heading") return <p key={index} className="playground-heading"><Inline nodes={block.inline} /></p>;
        if (block.kind === "list") {
          const items = block.items.map((item, itemIndex) => <li key={itemIndex}><Inline nodes={item} /></li>);
          return block.ordered ? <ol key={index}>{items}</ol> : <ul key={index}>{items}</ul>;
        }
        return (
          <p key={index}>
            {block.lines.map((line, lineIndex) => <Fragment key={lineIndex}>{lineIndex > 0 && <br />}<Inline nodes={line} /></Fragment>)}
          </p>
        );
      })}
    </>
  );
}

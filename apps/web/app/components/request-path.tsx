/**
 * Static request path for the connect screen.
 *
 * Architecture only, never live data, so it shows no numbers. Each box and
 * arrow follows the API pipeline in apps/api/src/routes/v1/chat.ts
 * (authenticate, validate, extract features, resolve the route, call the lane,
 * record metadata), ADR-0002 (the Worker owns model policy and applications
 * never receive provider keys) and the lane list in providers/lane.ts.
 */
export function RequestPath() {
  return (
    <section className="connect-path" aria-labelledby="connect-path-heading">
      <header className="connect-path-head">
        <h2 id="connect-path-heading">How a request is routed</h2>
        <p>The router records routing metadata only. Prompts and completions never enter the activity ledger. This console reads that ledger.</p>
      </header>
      <ol className="connect-path-grid">
        <li className="path-box">
          <h3>Agent or app</h3>
          <p>Calls one OpenAI-compatible base URL with a router API key. Provider keys stay in the Worker.</p>
        </li>
        <li className="path-box path-arrow-in">
          <h3>Smart Router Worker</h3>
          <ol className="path-steps">
            <li>Authenticate and validate</li>
            <li>Classify the task</li>
            <li>Pick the model and lane</li>
          </ol>
        </li>
        <li className="path-box path-arrow-in">
          <h3>Provider lane</h3>
          <p>OpenRouter (the fail-safe lane), OpenAI direct, Anthropic direct, Z.AI Coding Plan and Mistral platform.</p>
        </li>
      </ol>
    </section>
  );
}

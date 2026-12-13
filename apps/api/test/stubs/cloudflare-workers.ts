/**
 * Node-test runtime stub for the `cloudflare:workers` module.
 *
 * Only the Workflow runtime classes need a JavaScript implementation when
 * the real Hono app is imported under the Node vitest environment (the
 * `cloudflare:workers` specifier is a workerd-only runtime module).
 * Types still come from `@cloudflare/workers-types`; this file provides
 * the minimum constructor/run surface so importing the entrypoint (which
 * re-exports `AdaptivePolicyWorkflow`) never touches the real runtime.
 * The workers-runtime suites exercise the real Workflow types via the
 * Cloudflare vitest plugin.
 */
export class WorkflowEntrypoint {
  protected ctx: unknown;
  protected env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
  async run(..._args: unknown[]): Promise<unknown> {
    return null;
  }
}

export class WorkerEntrypoint {
  protected ctx: unknown;
  protected env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

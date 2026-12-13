import { describe, expect, it, vi } from "vitest";
import type { ProjectRecord } from "../../src/db/repositories";
import { staticCatalog } from "../../src/catalog/catalog";
import { handleShadowQueue, processShadowMessage } from "../../src/shadow/consumer";
import { buildShadowMessage } from "../../src/shadow/producer";
import type {
  ExpiredCapture,
  ShadowConsumerProject,
  ShadowEvaluationRow,
  ShadowEvaluationWrite,
  ShadowStore,
} from "../../src/shadow/store";
import { parseShadowQueueMessage, type ShadowProjectConfig, type ShadowQueueMessage } from "../../src/shadow/types";
import { decryptShadowCapture } from "../../src/shadow/capture";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { extractFeatures } from "../../src/routing/features";
import { planForMode, type EngineInput } from "../../src/routing/engine";
import { FakeUpstream } from "../fakes";
import { makeEnv } from "../helpers";
import { UpstreamCallError } from "../../src/providers/types";
import { policyDocHash } from "../../src/policy/loader";

const enabledConfig = (overrides: Partial<ShadowProjectConfig> = {}): ShadowProjectConfig => ({
  enabled: true,
  targetAlias: "glm-5.3",
  sampleBps: 10_000,
  perRequestCapMicrousd: 1_000_000,
  dailyCapMicrousd: 2_000_000,
  captureContent: false,
  retentionDays: 30,
  ...overrides,
});

class MemoryShadowStore implements ShadowStore {
  readonly claims = new Set<string>();
  readonly skips: Array<{ id: string; state: string }> = [];
  readonly evaluations: ShadowEvaluationRow[] = [];
  readonly captures: Array<{ jobId: string; r2Key: string }> = [];
  reservedMicrousd = 0;
  expired: ExpiredCapture[] = [];
  abandoned = 0;
  failReservation = false;

  constructor(readonly project: ShadowConsumerProject) {}

  async getProject(projectId: string): Promise<ShadowConsumerProject | null> {
    return projectId === this.project.id ? this.project : null;
  }

  async recordSkip(message: ShadowQueueMessage, state: "skipped_cap" | "skipped_config" | "skipped_policy"): Promise<void> {
    this.skips.push({ id: message.job_id, state });
  }

  async claim(message: ShadowQueueMessage): Promise<boolean> {
    if (this.claims.has(message.job_id)) return false;
    this.claims.add(message.job_id);
    return true;
  }

  async reserveDaily(_projectId: string, _day: string, amount: number, cap: number): Promise<boolean> {
    if (this.failReservation) throw new Error("reservation unavailable");
    if (this.reservedMicrousd + amount > cap) return false;
    this.reservedMicrousd += amount;
    return true;
  }

  async finish(_state: "completed" | "failed", evaluation: ShadowEvaluationWrite): Promise<void> {
    this.evaluations.push(evaluation);
  }

  async attachCapture(jobId: string, r2Key: string): Promise<void> {
    this.captures.push({ jobId, r2Key });
    const evaluation = this.evaluations.find((row) => row.jobId === jobId);
    if (evaluation !== undefined) evaluation.contentCaptured = true;
  }

  async listEvaluations(): Promise<ShadowEvaluationRow[]> {
    return [...this.evaluations];
  }

  async expiredCaptures(): Promise<ExpiredCapture[]> {
    return [...this.expired];
  }

  async clearCapture(jobId: string): Promise<void> {
    this.captures.splice(0, this.captures.length, ...this.captures.filter((row) => row.jobId !== jobId));
  }

  async markAbandoned(): Promise<number> {
    return this.abandoned;
  }
}

async function fixture(
  requestId: string,
  config: ShadowProjectConfig = enabledConfig(),
  primaryCompletion?: string,
  nowMs = Date.now(),
) {
  const h = makeEnv({ SHADOW_CONTENT_KEY: "test-only-content-key" });
  const request = {
    model: "auto:balance",
    router: { task: "classification" as const },
    messages: [{ role: "user" as const, content: "top-secret-prompt" }],
  };
  const features = extractFeatures({ request, policy: DEFAULT_POLICY, routerTotalTimeoutMs: 2_000 });
  const engineInput: EngineInput = {
    catalog: staticCatalog,
    policy: DEFAULT_POLICY,
    allowlist: new Set(["glm-5.3", "glm-5.3-flash", "claude-fable-5"]),
    features,
  };
  const primary = planForMode(engineInput, "balance").plan[0];
  if (primary === undefined) throw new Error("primary missing");
  const project: ProjectRecord = {
    id: "p-consumer",
    name: "p-consumer",
    environment: "dev",
    status: "active",
    defaultMode: "static:baseline",
    defaultPool: "all",
    allowedModels: [...engineInput.allowlist],
    dailyRequestLimit: 0,
    pseudonym: "prj_test",
    shadow: config,
  };
  const built = await buildShadowMessage({
    env: h.env,
    project,
    request,
    requestId,
    policyVersion: DEFAULT_POLICY.version,
    engineInput,
    features,
    primary,
    primaryCacheStatus: "skip",
    killSwitch: false,
    primaryCompletion,
    nowMs,
  });
  if (built.message === undefined) throw new Error(`message not built: ${built.status}`);
  const consumerProject: ShadowConsumerProject = {
    id: project.id,
    environment: project.environment,
    allowedModels: project.allowedModels,
    shadow: config,
  };
  return { h, message: built.message, store: new MemoryShadowStore(consumerProject) };
}

function validCompletion(content = "ok"): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content } }],
    usage: { prompt_tokens: 20, completion_tokens: 5 },
  }), { headers: { "content-type": "application/json" } });
}

describe("Stage 3 shadow consumer", () => {
  it("claims before call so duplicate delivery is billable at most once", async () => {
    const { h, message, store } = await fixture("request-duplicate");
    expect(parseShadowQueueMessage(message)).not.toBeNull();
    const adapter = new FakeUpstream();
    adapter.behavior = () => validCompletion();
    expect(await processShadowMessage(message, 1, { env: h.env, store, adapter })).toBe("ack");
    expect(store.skips).toEqual([]);
    expect(store.claims.size).toBe(1);
    expect(await processShadowMessage(message, 2, { env: h.env, store, adapter })).toBe("ack");
    expect(adapter.calls).toHaveLength(1);
    expect(store.evaluations).toHaveLength(1);
  });

  it("atomically reserves the daily cap across concurrent distinct jobs", async () => {
    const first = await fixture("request-cap-1");
    const second = await fixture("request-cap-2");
    const cap = first.message.estimated_microusd;
    first.store.project.shadow.dailyCapMicrousd = cap;
    const adapter = new FakeUpstream();
    adapter.behavior = () => validCompletion();
    await Promise.all([
      processShadowMessage(first.message, 1, { env: first.h.env, store: first.store, adapter }),
      processShadowMessage(second.message, 1, { env: first.h.env, store: first.store, adapter }),
    ]);
    expect(adapter.calls).toHaveLength(1);
    expect(first.store.reservedMicrousd).toBe(cap);
    expect(first.store.skips.some((row) => row.state === "skipped_cap")).toBe(true);
  });

  it("revalidates config and request identity before any provider call", async () => {
    const { h, message, store } = await fixture("request-revalidate");
    const adapter = new FakeUpstream();
    store.project.shadow.enabled = false;
    expect(await processShadowMessage(message, 1, { env: h.env, store, adapter })).toBe("ack");
    expect(adapter.calls).toHaveLength(0);

    const fresh = await fixture("request-tamper");
    const tampered = {
      ...fresh.message,
      request: {
        ...fresh.message.request,
        messages: [{ role: "user" as const, content: "tampered" }],
      },
    };
    expect(await processShadowMessage(tampered, 1, {
      env: fresh.h.env,
      store: fresh.store,
      adapter,
    })).toBe("ack");
    expect(adapter.calls).toHaveLength(0);

    const crossProject = await fixture("request-cross-project");
    expect(await processShadowMessage({ ...crossProject.message, project_id: "other-project" }, 1, {
      env: crossProject.h.env,
      store: crossProject.store,
      adapter,
    })).toBe("ack");
    expect(crossProject.store.claims.size).toBe(0);

    const primaryCost = await fixture("request-primary-cost");
    expect(await processShadowMessage({
      ...primaryCost.message,
      primary_estimated_microusd: primaryCost.message.primary_estimated_microusd + 1,
    }, 1, {
      env: primaryCost.h.env,
      store: primaryCost.store,
      adapter,
    })).toBe("ack");
    expect(primaryCost.store.skips.some((row) => row.state === "skipped_policy")).toBe(true);
  });

  it("revalidates current per-request caps and fails closed when policy authority is unavailable", async () => {
    const capped = await fixture("request-cap-revoked");
    capped.store.project.shadow.perRequestCapMicrousd = capped.message.estimated_microusd - 1;
    const adapter = new FakeUpstream();
    expect(await processShadowMessage(capped.message, 1, {
      env: capped.h.env,
      store: capped.store,
      adapter,
    })).toBe("ack");
    expect(adapter.calls).toHaveLength(0);
    expect(capped.store.skips.some((row) => row.state === "skipped_config")).toBe(true);

    const unavailable = await fixture("request-policy-unavailable");
    const baseDb = unavailable.h.env.DB;
    unavailable.h.env.DB = {
      prepare(sql: string) {
        if (/FROM policies/i.test(sql)) {
          return {
            bind() {
              return { first: async () => { throw new Error("D1 unavailable"); } };
            },
          };
        }
        return baseDb.prepare(sql);
      },
    } as unknown as D1Database;
    expect(await processShadowMessage(unavailable.message, 1, {
      env: unavailable.h.env,
      store: unavailable.store,
      adapter,
    })).toBe("retry");
    expect(unavailable.store.skips).toEqual([]);
    expect(adapter.calls).toHaveLength(0);
  });

  it("honors the current kill switch and authenticated retention age before claiming", async () => {
    const killed = await fixture("request-kill-switch");
    killed.h.env.ROUTER_KILL_SWITCH = "on";
    const adapter = new FakeUpstream();
    expect(await processShadowMessage(killed.message, 1, {
      env: killed.h.env,
      store: killed.store,
      adapter,
    })).toBe("ack");
    expect(killed.store.claims.size).toBe(0);

    const enqueuedAt = 1_700_000_000_000;
    const expired = await fixture(
      "request-expired",
      enabledConfig({ retentionDays: 1 }),
      undefined,
      enqueuedAt,
    );
    expect(await processShadowMessage(expired.message, 1, {
      env: expired.h.env,
      store: expired.store,
      adapter,
      now: () => enqueuedAt + 86_400_001,
    })).toBe("ack");
    expect(expired.store.claims.size).toBe(0);
    expect(adapter.calls).toHaveLength(0);
  });

  it("terminally skips when the accepted policy changes after enqueue", async () => {
    const { h, message, store } = await fixture("request-policy-revoked");
    const next = structuredClone(DEFAULT_POLICY);
    next.version = "v6";
    const hash = await policyDocHash(next);
    h.d1.policies.set("p-consumer:v6", {
      id: "policy-v6",
      project_id: "p-consumer",
      version: "v6",
      status: "accepted",
      document: JSON.stringify(next),
      doc_hash: hash,
      created_at: Date.now(),
      accepted_at: Date.now(),
    });
    const adapter = new FakeUpstream();
    expect(await processShadowMessage(message, 1, { env: h.env, store, adapter })).toBe("ack");
    expect(store.skips.some((row) => row.state === "skipped_policy")).toBe(true);
    expect(adapter.calls).toHaveLength(0);
  });

  it("acks malformed messages without D1 claims or provider calls", async () => {
    const { h, store } = await fixture("request-malformed");
    const adapter = new FakeUpstream();
    expect(await processShadowMessage({ schema: 1, unknown: true }, 1, {
      env: h.env,
      store,
      adapter,
    })).toBe("ack");
    expect(store.claims.size).toBe(0);
    expect(adapter.calls).toHaveLength(0);
  });

  it("records provider failure without retrying the claimed billable job", async () => {
    const { h, message, store } = await fixture("request-provider-fail");
    const adapter = new FakeUpstream();
    adapter.behavior = () => {
      throw new UpstreamCallError("router_upstream_failure", "provider down", { retryable: true });
    };
    expect(await processShadowMessage(message, 1, { env: h.env, store, adapter })).toBe("ack");
    expect(await processShadowMessage(message, 2, { env: h.env, store, adapter })).toBe("ack");
    expect(adapter.calls).toHaveLength(1);
    expect(store.evaluations[0]?.failureCode).toBe("router_upstream_failure");
  });

  it("never replays a permanent claim when cap reservation crashes", async () => {
    const { h, message, store } = await fixture("request-claim-crash");
    store.failReservation = true;
    const adapter = new FakeUpstream();
    expect(await processShadowMessage(message, 1, { env: h.env, store, adapter })).toBe("ack");
    expect(await processShadowMessage(message, 2, { env: h.env, store, adapter })).toBe("ack");
    expect(store.claims.size).toBe(1);
    expect(adapter.calls).toHaveLength(0);
  });

  it("acks malformed batch members independently and retries only transient valid work", async () => {
    const { h, message } = await fixture("request-batch-partial");
    const malformed = { body: { schema: 1, unknown: true }, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    const valid = { body: message, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleShadowQueue({
      queue: "shadow",
      messages: [malformed, valid],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    } as unknown as MessageBatch<unknown>, h.env);
    expect(malformed.ack).toHaveBeenCalledOnce();
    expect(malformed.retry).not.toHaveBeenCalled();
    expect(valid.ack).not.toHaveBeenCalled();
    expect(valid.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  });

  it("stores no raw content by default", async () => {
    const { h, message, store } = await fixture("request-no-capture");
    const adapter = new FakeUpstream();
    adapter.behavior = () => validCompletion("top-secret-completion");
    await processShadowMessage(message, 1, { env: h.env, store, adapter });
    expect(h.r2.objects.size).toBe(0);
    expect(store.captures).toHaveLength(0);
  });

  it("keeps metadata-only evaluation when capture is enabled but its secret is absent", async () => {
    const { h, message, store } = await fixture(
      "request-capture-no-key",
      enabledConfig({ captureContent: true }),
    );
    delete (h.env as { SHADOW_CONTENT_KEY?: string }).SHADOW_CONTENT_KEY;
    const adapter = new FakeUpstream();
    adapter.behavior = () => validCompletion("not-captured");
    expect(await processShadowMessage(message, 1, { env: h.env, store, adapter })).toBe("ack");
    expect(store.evaluations).toHaveLength(1);
    expect(store.evaluations[0]?.contentCaptured).toBe(false);
    expect(h.r2.objects.size).toBe(0);
  });

  it("requires opt-in plus secret and stores only opaque AES-GCM ciphertext", async () => {
    const primary = JSON.stringify({ choices: [{ message: { content: "primary-secret" } }] });
    const { h, message, store } = await fixture(
      "request-capture",
      enabledConfig({ captureContent: true }),
      primary,
    );
    const adapter = new FakeUpstream();
    adapter.behavior = () => validCompletion("shadow-secret");
    await processShadowMessage(message, 1, { env: h.env, store, adapter });
    expect(store.captures).toHaveLength(1);
    const key = store.captures[0]?.r2Key;
    if (key === undefined) throw new Error("capture key missing");
    expect(key).toMatch(/^shadow\/v1\/[0-9a-f]{48}\.bin$/);
    const encrypted = h.r2.objects.get(key);
    if (encrypted === undefined) throw new Error("ciphertext missing");
    const visible = new TextDecoder().decode(encrypted);
    expect(visible).not.toContain("top-secret-prompt");
    expect(visible).not.toContain("shadow-secret");
    const clear = await decryptShadowCapture("test-only-content-key", encrypted, message.job_id);
    expect(clear?.request.messages[0]?.content).toBe("top-secret-prompt");
    expect(clear?.shadow_completion).toContain("shadow-secret");
  });
});

/**
 * Stage 1 router-overhead benchmark (PRD §10 Stage 1 pass criterion,
 * ADR-0007). Measures the p95 WALL TIME the router adds to a request,
 * with provider time subtracted, against a fake in-memory provider —
 * reproducible, offline, no paid calls.
 *
 * Load profile (defaults; override with env knobs):
 *   - 50 warmup requests (not measured)
 *   - BENCH_N requests measured (default 400)
 *   - BENCH_CONCURRENCY in-flight requests (default 8)
 *   - assertion: p95 overhead <= BENCH_P95_LIMIT_MS (default 75, the
 *     PRD Stage 1 budget)
 *
 * "Router overhead" per request = (time from dispatch to the fully read
 * response) minus (time the fake provider spent producing its result),
 * measured per-request via a unique marker in the forwarded body so
 * concurrent requests cannot misattribute provider time. The 75 ms
 * budget is orders of magnitude above the in-process median, so slow
 * CI runners do not flake; nothing here asserts on tight wall-clock
 * values.
 *
 * Run: `pnpm bench` (repo root) or
 * `pnpm --filter @ai-smart-router/api bench`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import process from "node:process";
import { chatRequest, makeEnv, seedKey, seedProject, type TestHarness } from "../helpers";

/**
 * Node-side env accessor (this suite runs under Vitest's node pool;
 * `process` is not part of the Workers type surface).
 */
function nodeEnv(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

/** Every BENCH_* knob must be a positive finite integer — no NaN/0/Infinity slips. */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = nodeEnv(name, String(fallback));
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive finite integer (got ${raw === "" ? "(empty)" : raw})`);
  }
  return n;
}

const WARMUP_N = positiveIntEnv("BENCH_WARMUP", 50);
const N = positiveIntEnv("BENCH_N", 400);
const CONCURRENCY = positiveIntEnv("BENCH_CONCURRENCY", 8);
const P95_LIMIT_MS = positiveIntEnv("BENCH_P95_LIMIT_MS", 75);

const SSE_BODY = Array.from({ length: 16 }, (_, i) => `data: chunk-${i}\n\n`).join("") +
  "data: [DONE]\n\n";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1];
}

function summarize(samples: number[]): Record<string, number> {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

describe("stage 1 router overhead benchmark (fake provider)", () => {
  let h: TestHarness;
  let key: string;
  const providerMsByMarker = new Map<number, number>();

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h = makeEnv();
    const projectId = await seedProject(h.d1, { id: "bench-project" });
    key = await seedKey(h.d1, projectId);

    // Instant fake provider that records its own production time per
    // request, keyed by the `user` marker so concurrency cannot
    // misattribute it.
    h.upstream.behavior = (call) => {
      const t0 = performance.now();
      let marker = -1;
      let wantsStream = false;
      try {
        const parsed = JSON.parse(call.body) as { user?: string; stream?: boolean };
        marker = parsed.user?.startsWith("bench-") ? Number(parsed.user.slice(6)) : -1;
        wantsStream = parsed.stream === true;
      } catch {
        marker = -1;
      }
      const res = new Response(wantsStream ? SSE_BODY : JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": wantsStream ? "text/event-stream" : "application/json" },
      });
      if (marker >= 0) providerMsByMarker.set(marker, performance.now() - t0);
      return res;
    };
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  async function runScenario(
    label: string,
    stream: boolean,
    count: number,
  ): Promise<number[]> {
    const overheads: number[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next;
        if (i >= count) return;
        next += 1;
        const t0 = performance.now();
        const res = await chatRequest(h.env, key, {
          model: "auto:balance",
          stream,
          messages: [{ role: "user", content: `bench ${i}` }],
          user: `bench-${i}`,
        });
        // Every measured response must be a real routed success: a
        // fast failure (4xx/5xx envelope) must never count as a sample.
        if (res.status !== 200) {
          throw new Error(`bench request ${i} returned ${res.status}, expected 200`);
        }
        const requiredHeaders: Array<[string, string]> = [
          ["x-router-request-id", ""],
          ["x-router-model", "glm-5.3-flash"],
          ["x-router-policy-version", "v5"],
          ["x-router-cache-status", "skip"],
          ["x-router-fallback-count", "0"],
        ];
        for (const [header, expected] of requiredHeaders) {
          const got = res.headers.get(header);
          if (expected === "" ? got === null || got === "" : got !== expected) {
            throw new Error(`bench request ${i}: header ${header} was ${got ?? "(missing)"}, expected ${expected || "(non-empty)"}`);
          }
        }
        const bodyText = await res.text(); // read the body to completion (stream or not)
        const bodyOk = stream ? bodyText.endsWith("data: [DONE]\n\n") : bodyText === '{"ok":true}';
        if (!bodyOk) {
          throw new Error(`bench request ${i}: body did not match the expected ${stream ? "SSE termination" : "JSON completion"}`);
        }
        const totalMs = performance.now() - t0;
        const providerMs = providerMsByMarker.get(i) ?? 0;
        overheads.push(totalMs - providerMs);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    report(label, overheads);
    return overheads;
  }

  function report(label: string, overheads: number[]): void {
    const s = summarize(overheads);
    console.info(
      `[bench] ${label}: n=${s.n} p50=${s.p50.toFixed(2)}ms p90=${s.p90.toFixed(2)}ms ` +
        `p95=${s.p95.toFixed(2)}ms p99=${s.p99.toFixed(2)}ms max=${s.max.toFixed(2)}ms ` +
        `(provider time excluded; concurrency=${CONCURRENCY}, limit=${P95_LIMIT_MS}ms)`,
    );
  }

  it("p95 router overhead (non-streaming) stays within the 75ms budget", async () => {
    await runScenario("warmup/non-streaming", false, WARMUP_N);
    const samples = await runScenario("non-streaming", false, N);
    const s = summarize(samples);
    expect(s.n).toBe(N);
    expect(s.p95).toBeLessThan(P95_LIMIT_MS);
  });

  it("rejects malformed BENCH_* knobs instead of silently defaulting", () => {
    const saved = process.env.BENCH_N;
    try {
      for (const bad of ["0", "-4", "2.5", "abc", "Infinity", ""]) {
        process.env.BENCH_N = bad;
        expect(() => positiveIntEnv("BENCH_N", 400), `knob=${bad}`).toThrow(/positive finite integer/);
      }
    } finally {
      if (saved === undefined) delete process.env.BENCH_N;
      else process.env.BENCH_N = saved;
    }
  });

  it("p95 router overhead (streaming SSE to completion) stays within the 75ms budget", async () => {
    await runScenario("warmup/streaming", true, WARMUP_N);
    const samples = await runScenario("streaming", true, N);
    const s = summarize(samples);
    expect(s.n).toBe(N);
    expect(s.p95).toBeLessThan(P95_LIMIT_MS);
  });

  it("fake provider is effectively instant (measurement is router-dominated)", async () => {
    await runScenario("provider-sanity", false, 100);
    const times = [...providerMsByMarker.values()];
    const mean = times.reduce((a, b) => a + b, 0) / Math.max(1, times.length);
    console.info(`[bench] fake provider mean production time: ${mean.toFixed(3)}ms`);
    expect(mean).toBeLessThan(5);
  });
});

import { describe, expect, it, vi } from "vitest";
import { RouterError } from "../../src/errors";
import {
  type AIGatewayRun,
  type AIGatewayRunRequest,
  OpenRouterViaAIGateway,
} from "../../src/providers/openrouter";
import { attachStreamWatchdog } from "../../src/providers/watchdog";
import { makeEnv } from "../helpers";

function envWithBinding(overrides: Record<string, unknown> = {}) {
  return makeEnv(overrides);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function abortableGatewayRun(): {
  run: AIGatewayRun;
  requests: Array<{ request: AIGatewayRunRequest; signal: AbortSignal }>;
} {
  const requests: Array<{ request: AIGatewayRunRequest; signal: AbortSignal }> = [];
  const run: AIGatewayRun = (request, options) => {
    requests.push({ request, signal: options.signal });
    return new Promise<Response>((_, reject) => {
      if (options.signal instanceof AbortSignal) {
        if (options.signal.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        options.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }
    });
  };
  return { run, requests };
}

describe("OpenRouter adapter", () => {
  const opts = { totalTimeoutMs: 5000, firstByteTimeoutMs: 2000, idleTimeoutMs: 1000 };

  it("sends catalog-derived body with provider auth, binding auth, skip-cache, and no caller headers", async () => {
    const { env } = envWithBinding();
    let seen: { request: AIGatewayRunRequest; headers: Headers } | null = null;
    const run: AIGatewayRun = async (request) => {
      seen = {
        request,
        headers: new Headers(request.headers),
      };
      return new Response('{"id":"x"}', { headers: { "content-type": "application/json" } });
    };
    const adapter = new OpenRouterViaAIGateway(env, run);
    const res = await adapter.chat(
      { upstreamModel: "z-ai/glm-5.3", body: '{"model":"z-ai/glm-5.3"}', stream: false },
      opts,
    );
    expect(res.status).toBe(200);
    expect(seen!.request.provider).toBe("openrouter");
    expect(seen!.request.endpoint).toBe("v1/chat/completions");
    expect(seen!.headers.get("authorization")).toBe("Bearer test-only-openrouter-key");
    expect(seen!.headers.get("cf-aig-skip-cache")).toBe("true");
    expect(seen!.headers.get("cf-aig-authorization")).toBeNull();
    expect(seen!.request.query).toEqual({ model: "z-ai/glm-5.3" });
  });

  it("uses the AI binding without either manual gateway auth header", async () => {
    const { env } = envWithBinding();
    let headers: Headers | null = null;
    const run: AIGatewayRun = async (request) => {
      headers = new Headers(request.headers);
      return new Response("null");
    };
    await new OpenRouterViaAIGateway(env, run).chat(
      { upstreamModel: "m", body: "{}", stream: false },
      opts,
    );
    expect(headers!.get("cf-aig-authorization")).toBeNull();
    expect(headers!.get("cf-aig-auth-token")).toBeNull();
  });

  it("preserves only safe gateway and generation response headers", async () => {
    const { env } = envWithBinding();
    const run: AIGatewayRun = async () => new Response("{}", { headers: {
      "content-type": "application/json",
      "cf-aig-log-id": "log-safe",
      "cf-aig-cache-status": "HIT",
      "x-generation-id": "gen-safe",
      "set-cookie": "secret=bad",
      "authorization": "Bearer bad",
    } });
    const response = await new OpenRouterViaAIGateway(env, run).chat(
      { upstreamModel: "m", body: "{}", stream: false },
      opts,
    );
    expect(response.headers.get("cf-aig-log-id")).toBe("log-safe");
    expect(response.headers.get("cf-aig-cache-status")).toBe("HIT");
    expect(response.headers.get("x-generation-id")).toBe("gen-safe");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("authorization")).toBeNull();
  });

  it("fails closed when the AI binding is missing", async () => {
    const { env } = makeEnv({ AI: undefined });
    await expect(
      new OpenRouterViaAIGateway(env, async () => new Response("null")).chat(
        { upstreamModel: "m", body: "{}", stream: false },
        opts,
      ),
    ).rejects.toMatchObject({ code: "router_config_error", status: 503 });
  });

  it("maps every non-2xx final status to router_upstream_failure without leaking the body", async () => {
    const { env } = envWithBinding();
    for (const status of [300, 399, 500]) {
      const run: AIGatewayRun = async () =>
        new Response('{"error":{"message":"secret provider detail"}}', { status });
      await expect(
        new OpenRouterViaAIGateway(env, run).chat(
          { upstreamModel: "m", body: "{}", stream: false },
          opts,
        ),
      ).rejects.toMatchObject({ code: "router_upstream_failure", status: 502 });
    }
  });

  it("maps transport errors to router_upstream_failure and aborts to router_upstream_timeout", async () => {
    const { env } = envWithBinding();
    const failing: AIGatewayRun = async () => {
      throw new TypeError("network down");
    };
    await expect(
      new OpenRouterViaAIGateway(env, failing).chat(
        { upstreamModel: "m", body: "{}", stream: false },
        opts,
      ),
    ).rejects.toMatchObject({ code: "router_upstream_failure" });

    const { run } = abortableGatewayRun();
    await expect(
      new OpenRouterViaAIGateway(env, run).chat(
        { upstreamModel: "m", body: "{}", stream: false },
        { totalTimeoutMs: 30, firstByteTimeoutMs: 20, idleTimeoutMs: 10 },
      ),
    ).rejects.toMatchObject({ code: "router_upstream_timeout", status: 504 });
  });

  it("fails closed on missing provider credential or invalid env", async () => {
    const noKey = envWithBinding({ OPENROUTER_API_KEY: undefined });
    await expect(
      new OpenRouterViaAIGateway(noKey.env, async () => new Response("null")).chat(
        { upstreamModel: "m", body: "{}", stream: false },
        opts,
      ),
    ).rejects.toMatchObject({ code: "router_config_error" });

    const badEnv = envWithBinding({ CF_GATEWAY_ID: "bad gateway id" });
    await expect(
      new OpenRouterViaAIGateway(badEnv.env, async () => new Response("null")).chat(
        { upstreamModel: "m", body: "{}", stream: false },
        opts,
      ),
    ).rejects.toMatchObject({ code: "router_config_error" });
  });

  it("throws RouterError instances (never raw fetch errors)", async () => {
    const { env } = envWithBinding();
    const run: AIGatewayRun = async () => {
      throw new Error("boom");
    };
    const err = await new OpenRouterViaAIGateway(env, run)
      .chat({ upstreamModel: "m", body: "{}", stream: false }, opts)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouterError);
  });
});

describe("adapter stream deadlines", () => {
  const encoder = new TextEncoder();

  it("does not abort a healthy long stream with stale fetch-phase timers", async () => {
    const { env } = envWithBinding();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    let aborted = false;
    const run: AIGatewayRun = async (_request, options) => {
      options.signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Response(readable, { headers: { "content-type": "text/event-stream" } });
    };
    const res = await new OpenRouterViaAIGateway(env, run).chat(
      { upstreamModel: "m", body: "{}", stream: true },
      // first-byte budget is 60ms; the stream deliberately keeps flowing
      // long past it — a stale fetch timer would abort it.
      { totalTimeoutMs: 10_000, firstByteTimeoutMs: 60, idleTimeoutMs: 5_000 },
    );
    const writer = writable.getWriter();
    const reader = res.body!.getReader();

    const first = reader.read();
    await writer.write(encoder.encode("one"));
    expect(new TextDecoder().decode((await first).value as Uint8Array)).toBe("one");

    await sleep(180); // past the 60ms first-byte budget and then some

    const second = reader.read();
    await writer.write(encoder.encode("two"));
    expect(new TextDecoder().decode((await second).value as Uint8Array)).toBe("two");

    await writer.close();
    expect((await reader.read()).done).toBe(true);
    expect(aborted).toBe(false);
  });

  it("enforces the remaining total deadline on the stream, measured from request start", async () => {
    const { env } = envWithBinding();
    const headerDelayMs = 150;
    const { readable } = new TransformStream<Uint8Array, Uint8Array>(); // never sends a byte
    const run: AIGatewayRun = async (_request, options) => {
      options.signal.addEventListener("abort", () => void readable.cancel().catch(() => undefined));
      await sleep(headerDelayMs);
      return new Response(readable, { headers: { "content-type": "text/event-stream" } });
    };
    const startedAt = Date.now();
    const res = await new OpenRouterViaAIGateway(env, run).chat(
      { upstreamModel: "m", body: "{}", stream: true },
      { totalTimeoutMs: 300, firstByteTimeoutMs: 5_000, idleTimeoutMs: 5_000 },
    );
    await expect(res.body!.getReader().read()).rejects.toThrow(/router_upstream_timeout:total/);
    const elapsed = Date.now() - startedAt;
    // Correct behavior: total fires ~300ms after START (~150ms after
    // attach). The old bug restarted the full budget at attach time,
    // which would fire around 450ms.
    expect(elapsed).toBeLessThan(420);
  });

  it("enforces the remaining first-body-byte deadline after slow headers", async () => {
    const { env } = envWithBinding();
    const { readable } = new TransformStream<Uint8Array, Uint8Array>(); // silent body
    const run: AIGatewayRun = async () => {
      await sleep(100);
      return new Response(readable, { headers: { "content-type": "text/event-stream" } });
    };
    const startedAt = Date.now();
    const res = await new OpenRouterViaAIGateway(env, run).chat(
      { upstreamModel: "m", body: "{}", stream: true },
      { totalTimeoutMs: 10_000, firstByteTimeoutMs: 250, idleTimeoutMs: 5_000 },
    );
    await expect(res.body!.getReader().read()).rejects.toThrow(/router_upstream_timeout:first_byte/);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(380);
  });
});

describe("stream watchdog", () => {
  it("passes chunks through untouched", async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const wrapped = attachStreamWatchdog(readable, {
      firstByteTimeoutMs: 1000,
      idleTimeoutMs: 1000,
      totalTimeoutMs: 5000,
      onTimeout: () => undefined,
    });
    const writer = writable.getWriter();
    const reader = wrapped.getReader();
    const encoder = new TextEncoder();
    // Reads are issued before writes resolve: web streams are
    // demand-driven, so the consumer must pull while the producer pushes.
    const firstRead = reader.read();
    await writer.write(encoder.encode("one"));
    expect(new TextDecoder().decode((await firstRead).value)).toBe("one");
    const secondRead = reader.read();
    await writer.write(encoder.encode("two"));
    expect(new TextDecoder().decode((await secondRead).value)).toBe("two");
    await writer.close();
    expect((await reader.read()).done).toBe(true);
  });

  it("terminates the stream on idle timeout", async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const causes: string[] = [];
    const wrapped = attachStreamWatchdog(readable, {
      firstByteTimeoutMs: 500,
      idleTimeoutMs: 30,
      totalTimeoutMs: 5000,
      onTimeout: (cause) => causes.push(cause),
    });
    const writer = writable.getWriter();
    const reader = wrapped.getReader();
    const firstRead = reader.read();
    await writer.write(new TextEncoder().encode("x"));
    await firstRead;
    await expect(reader.read()).rejects.toThrow(/router_upstream_timeout:idle/);
    expect(causes).toContain("idle");
  });

  it("terminates before the first byte when nothing arrives", async () => {
    const { readable } = new TransformStream<Uint8Array, Uint8Array>();
    const causes: string[] = [];
    const wrapped = attachStreamWatchdog(readable, {
      firstByteTimeoutMs: 20,
      idleTimeoutMs: 1000,
      totalTimeoutMs: 5000,
      onTimeout: (cause) => causes.push(cause),
    });
    await expect(wrapped.getReader().read()).rejects.toThrow(/router_upstream_timeout:first_byte/);
    expect(causes).toContain("first_byte");
  });

  it("fires immediately when the remaining budget is already exhausted", async () => {
    const { readable } = new TransformStream<Uint8Array, Uint8Array>();
    const wrapped = attachStreamWatchdog(readable, {
      firstByteTimeoutMs: 1000,
      idleTimeoutMs: 1000,
      totalTimeoutMs: -50, // non-positive remaining budget
      onTimeout: () => undefined,
    });
    await expect(wrapped.getReader().read()).rejects.toThrow(/router_upstream_timeout:total/);
  });

  it("clears every timer and cancels the source when the downstream cancels", async () => {
    const encoder = new TextEncoder();
    let sourceCancelled: string = "not-cancelled";
    const source = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode("x"));
      },
      cancel(reason) {
        sourceCancelled = reason === undefined ? "cancelled" : String(reason);
      },
    });
    const causes: string[] = [];
    const wrapped = attachStreamWatchdog(source, {
      firstByteTimeoutMs: 50,
      idleTimeoutMs: 40,
      totalTimeoutMs: 80,
      onTimeout: (cause) => causes.push(cause),
    });
    const reader = wrapped.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("x");

    // Downstream cancels long before any budget expires.
    await reader.cancel("client-gone");

    // No delayed onTimeout may fire after cancellation, ever.
    await sleep(250); // past every budget (50/40/80ms)
    expect(causes).toEqual([]);
    expect(sourceCancelled).toBe("client-gone");
  });

  it("cancels the upstream source when a deadline expires", async () => {
    const encoder = new TextEncoder();
    let sourceCancelled: unknown = "not-cancelled";
    const source = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode("x"));
      },
      cancel(reason) {
        sourceCancelled = reason;
      },
    });
    const wrapped = attachStreamWatchdog(source, {
      firstByteTimeoutMs: 5000,
      idleTimeoutMs: 30,
      totalTimeoutMs: 5000,
      onTimeout: () => undefined,
    });
    const reader = wrapped.getReader();
    await reader.read();
    await expect(reader.read()).rejects.toThrow(/router_upstream_timeout:idle/);
    await vi.waitFor(() => {
      expect(sourceCancelled).toBeInstanceOf(Error);
      expect((sourceCancelled as Error).message).toBe("router_upstream_timeout:idle");
    });
  });

  it("never fires onTimeout after a naturally completed stream", async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const causes: string[] = [];
    const wrapped = attachStreamWatchdog(readable, {
      firstByteTimeoutMs: 40,
      idleTimeoutMs: 40,
      totalTimeoutMs: 60,
      onTimeout: (cause) => causes.push(cause),
    });
    const writer = writable.getWriter();
    const reader = wrapped.getReader();
    const r1 = reader.read();
    await writer.write(new TextEncoder().encode("a"));
    await r1;
    const r2 = reader.read();
    await writer.close();
    await r2;
    expect((await reader.read()).done).toBe(true);
    await sleep(150); // past every budget
    expect(causes).toEqual([]);
  });

  it("preserves unbuffered backpressure: nothing flows without a pull", async () => {
    const encoder = new TextEncoder();
    let produced = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(ctrl) {
          produced += 1;
          ctrl.enqueue(encoder.encode(`c${produced}`));
          if (produced >= 3) ctrl.close();
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    const wrapped = attachStreamWatchdog(source, {
      firstByteTimeoutMs: 5000,
      idleTimeoutMs: 5000,
      totalTimeoutMs: 5000,
      onTimeout: () => undefined,
    });
    await sleep(50);
    expect(produced).toBe(0); // no chunk is pulled while nobody reads

    const reader = wrapped.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("c1");
    expect(produced).toBe(1); // exactly one chunk per pull, never buffered ahead
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("c2");
    expect(produced).toBe(2);
    const third = await reader.read();
    expect(third.done).toBe(false);
    expect(new TextDecoder().decode(third.value)).toBe("c3");
    expect(produced).toBe(3);
    expect((await reader.read()).done).toBe(true);
  });
});

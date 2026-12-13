import { describe, expect, it } from "vitest";
import {
  observeStreamEnd,
  type StreamObservation,
  type StreamOutcome,
} from "../../src/providers/observe";

describe("stream lifecycle observer", () => {
  const encoder = new TextEncoder();

  it("reports completed when the body drains normally", async () => {
    const outcomes: StreamOutcome[] = [];
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const observed = observeStreamEnd(readable, (o) => outcomes.push(o.outcome));
    const writer = writable.getWriter();
    const reader = observed.getReader();
    const read = reader.read();
    await writer.write(encoder.encode("chunk"));
    expect(new TextDecoder().decode((await read).value)).toBe("chunk");
    await writer.close();
    expect((await reader.read()).done).toBe(true);
    expect(outcomes).toEqual(["completed"]);
  });

  it("reports cancelled when the client cancels the body", async () => {
    const outcomes: StreamOutcome[] = [];
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const observed = observeStreamEnd(readable, (o) => outcomes.push(o.outcome));
    const writer = writable.getWriter();
    // Reads/writes are demand-driven now: the write stays pending
    // (backpressured) because nobody pulls before the cancel.
    const writeP = writer.write(encoder.encode("chunk")).catch(() => undefined);
    await observed.cancel("client gone");
    expect(outcomes).toEqual(["cancelled"]);
    await writeP;
  });

  it("maps watchdog terminations to timeout", async () => {
    const outcomes: StreamOutcome[] = [];
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(encoder.encode("x"));
        else controller.error(new Error("router_upstream_timeout:idle"));
      },
    });
    const observed = observeStreamEnd(source, (o) => outcomes.push(o.outcome));
    const reader = observed.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("x");
    await expect(reader.read()).rejects.toThrow(/router_upstream_timeout:idle/);
    expect(outcomes).toEqual(["timeout"]);
  });

  it("maps non-watchdog errors to error", async () => {
    const outcomes: StreamOutcome[] = [];
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("connection reset"));
      },
    });
    const observed = observeStreamEnd(source, (o) => outcomes.push(o.outcome));
    await expect(observed.getReader().read()).rejects.toThrow(/connection reset/);
    expect(outcomes).toEqual(["error"]);
  });

  it("settles exactly once", async () => {
    const outcomes: StreamOutcome[] = [];
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const observed = observeStreamEnd(readable, (o) => outcomes.push(o.outcome));
    const writer = writable.getWriter();
    const reader = observed.getReader();
    // Demand-driven: issue each read before the write it consumes.
    const r1 = reader.read();
    void writer.write(encoder.encode("x")).catch(() => undefined);
    await r1;
    const r2 = reader.read();
    await writer.close();
    await r2; // done -> completed
    await observed.cancel().catch(() => undefined); // second settle ignored
    expect(outcomes).toEqual(["completed"]);
  });

  it("extracts final SSE usage without changing streamed bytes", async () => {
    const observations: StreamObservation[] = [];
    const payload = 'data: {"id":"gen-1","model":"z-ai/glm","choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4,"cost":0.000021,"prompt_tokens_details":{"cached_tokens":3},"completion_tokens_details":{"reasoning_tokens":2}}}\n\ndata: [DONE]\n\n';
    const source = new Response(payload).body as ReadableStream<Uint8Array>;
    const observed = observeStreamEnd(source, (o) => observations.push(o), {
      contentType: "text/event-stream",
      startedAt: Date.now() - 5,
    });
    expect(await new Response(observed).text()).toBe(payload);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      outcome: "completed",
      provider: {
        generationId: "gen-1",
        upstreamModel: "z-ai/glm",
        finishReason: "stop",
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: 3,
        reasoningTokens: 2,
        actualMicrousd: 21,
      },
    });
  });
});

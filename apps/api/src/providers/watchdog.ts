/**
 * Streaming watchdog: enforces first-body-byte, idle, and total
 * deadlines on an upstream body without buffering it.
 *
 * Design (reader-based, not pipeThrough): the wrapped stream owns a
 * reader on the source and exposes a demand-driven `pull` — one chunk
 * per pull, so backpressure stays unbuffered. Downstream cancellation
 * is handled by the ReadableStream `cancel` algorithm directly: every
 * timer is cleared and the *source* reader is cancelled, releasing the
 * upstream. (A TransformStream transformer's `cancel` is not a valid
 * hook for this: it is only reached via pipe-to plumbing and gives no
 * guarantee the source is released before pending timers fire.)
 *
 * Expiry calls `onTimeout` once (e.g. to abort the fetch), errors the
 * readable side so clients observe a terminated stream, and cancels the
 * source reader; no delayed `onTimeout` can fire after completion,
 * error, or cancellation. All budgets are relative to the moment the
 * watchdog attaches; callers pass the *remaining* first-byte/total
 * budgets measured from request start (see OpenRouterViaAIGateway). A
 * non-positive budget fires immediately — the deadline has already
 * elapsed.
 */
export type WatchdogCause = "first_byte" | "idle" | "total";

export interface WatchdogOptions {
  firstByteTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  /** Called once when a deadline expires (e.g. to abort the fetch). */
  onTimeout: (cause: WatchdogCause) => void;
}

/** Clamp to a valid setTimeout delay; <=0 means "fire on the next tick". */
function delayMs(ms: number): number {
  return Math.max(0, ms);
}

const timeoutError = (cause: WatchdogCause): Error =>
  new Error(`router_upstream_timeout:${cause}`);

export function attachStreamWatchdog(
  body: ReadableStream<Uint8Array>,
  opts: WatchdogOptions,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let firstByteSeen = false;
  let finished = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;

  const clearTimers = (): void => {
    clearTimeout(idleTimer);
    clearTimeout(firstByteTimer);
    clearTimeout(totalTimer);
  };

  /** Cancel the source reader; swallow rejection (the source is gone). */
  const releaseSource = (reason: unknown): Promise<void> =>
    reader.cancel(reason).then(
      () => undefined,
      () => undefined,
    );

  const fire = (cause: WatchdogCause): void => {
    if (finished) return;
    finished = true;
    clearTimers();
    opts.onTimeout(cause);
    void releaseSource(timeoutError(cause));
    try {
      controller?.error(timeoutError(cause));
    } catch {
      // The readable side is already closed/errored; nothing to do.
    }
  };

  const armIdle = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fire("idle"), delayMs(opts.idleTimeoutMs));
  };

  const settle = (): void => {
    finished = true;
    clearTimers();
  };

  const firstByteTimer: ReturnType<typeof setTimeout> = setTimeout(
    () => fire("first_byte"),
    delayMs(opts.firstByteTimeoutMs),
  );
  const totalTimer: ReturnType<typeof setTimeout> = setTimeout(
    () => fire("total"),
    delayMs(opts.totalTimeoutMs),
  );

  return new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        controller = ctrl;
      },
      async pull(ctrl) {
        if (finished) return;
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } catch (err) {
          settle();
          ctrl.error(err);
          return;
        }
        if (finished) return; // timed out or cancelled mid-read
        if (result.done) {
          settle();
          ctrl.close();
          return;
        }
        if (!firstByteSeen) {
          firstByteSeen = true;
          clearTimeout(firstByteTimer);
        }
        armIdle();
        ctrl.enqueue(result.value);
      },
      cancel(reason) {
        settle();
        return releaseSource(reason);
      },
    },
    // HWM 0: the source is only read when the consumer pulls — no
    // chunk is ever buffered ahead, so backpressure is unbuffered.
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
}

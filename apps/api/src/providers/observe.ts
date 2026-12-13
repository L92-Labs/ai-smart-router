/**
 * Route-level stream lifecycle observer. Wraps a response body in a
 * pass-through ReadableStream that reports exactly how the body ended —
 * completed, cancelled by the client, timed out by the watchdog, or
 * errored — so telemetry records the real stream outcome instead of
 * declaring success at headers (PRD §11 observability, TRD §6 step 13).
 *
 * Reads are demand-driven: nothing is pulled from the upstream until
 * the client pulls, so the body stays unbuffered.
 */
export type StreamOutcome = "completed" | "cancelled" | "timeout" | "error";

export interface ProviderTelemetry {
  providerName?: string;
  upstreamModel?: string;
  generationId?: string;
  finishReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  actualMicrousd?: number;
  /** Client-visible request start to selected upstream dispatch. */
  routerDecisionMs?: number;
  /** Selected upstream dispatch to response headers. */
  upstreamHeadersMs?: number;
  /** Selected upstream dispatch to first response body chunk. */
  upstreamTimeToFirstTokenMs?: number;
  /** Client-visible request start to first response body chunk. */
  timeToFirstTokenMs?: number;
}

export interface StreamObservation {
  outcome: StreamOutcome;
  provider: ProviderTelemetry;
}

const MAX_METADATA_BODY_BYTES = 1_048_576;

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function recordJsonMetadata(value: unknown, target: ProviderTelemetry): void {
  if (typeof value !== "object" || value === null) return;
  const obj = value as Record<string, unknown>;
  target.generationId = nonEmptyString(obj.id) ?? target.generationId;
  target.upstreamModel = nonEmptyString(obj.model) ?? target.upstreamModel;
  target.providerName =
    nonEmptyString(obj.provider_name) ?? nonEmptyString(obj.provider) ?? target.providerName;

  const choices: unknown[] = Array.isArray(obj.choices) ? obj.choices as unknown[] : [];
  const firstChoice = choices[0];
  if (typeof firstChoice === "object" && firstChoice !== null) {
    target.finishReason =
      nonEmptyString((firstChoice as Record<string, unknown>).finish_reason) ?? target.finishReason;
  }

  const usage = typeof obj.usage === "object" && obj.usage !== null
    ? obj.usage as Record<string, unknown>
    : null;
  if (usage !== null) {
    target.inputTokens = nonNegativeInteger(usage.prompt_tokens) ?? target.inputTokens;
    target.outputTokens = nonNegativeInteger(usage.completion_tokens) ?? target.outputTokens;
    const promptDetails = typeof usage.prompt_tokens_details === "object" && usage.prompt_tokens_details !== null
      ? usage.prompt_tokens_details as Record<string, unknown>
      : null;
    const completionDetails = typeof usage.completion_tokens_details === "object" && usage.completion_tokens_details !== null
      ? usage.completion_tokens_details as Record<string, unknown>
      : null;
    target.cacheReadTokens =
      nonNegativeInteger(promptDetails?.cached_tokens) ?? target.cacheReadTokens;
    target.reasoningTokens =
      nonNegativeInteger(completionDetails?.reasoning_tokens) ?? target.reasoningTokens;
    if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) {
      target.actualMicrousd = Math.round(usage.cost * 1_000_000);
    }
  }
  const metadata = typeof obj.openrouter_metadata === "object" && obj.openrouter_metadata !== null
    ? obj.openrouter_metadata as Record<string, unknown>
    : null;
  if (metadata !== null) {
    target.providerName =
      nonEmptyString(metadata.provider_name) ?? nonEmptyString(metadata.provider) ?? target.providerName;
  }
}

function tryRecordJson(text: string, target: ProviderTelemetry): void {
  try {
    recordJsonMetadata(JSON.parse(text) as unknown, target);
  } catch {
    // Telemetry parsing is best-effort and can never alter response delivery.
  }
}

/** Extract metadata from an already-bounded JSON response. */
export function providerTelemetryFromJson(
  text: string,
  initial: ProviderTelemetry = {},
): ProviderTelemetry {
  const provider = { ...initial };
  tryRecordJson(text, provider);
  return provider;
}

/** Watchdog terminations carry `router_upstream_timeout:<cause>`. */
function outcomeFromError(err: unknown): StreamOutcome {
  return err instanceof Error && /router_upstream_timeout:(first_byte|idle|total)/.test(err.message)
    ? "timeout"
    : "error";
}

export function observeStreamEnd(
  body: ReadableStream<Uint8Array>,
  onEnd: (observation: StreamObservation) => void,
  options: {
    contentType?: string;
    startedAt?: number;
    upstreamStartedAt?: number;
    initial?: ProviderTelemetry;
  } = {},
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const provider: ProviderTelemetry = { ...options.initial };
  const isSse = options.contentType?.toLowerCase().includes("text/event-stream") === true;
  let text = "";
  let collecting = true;
  let firstChunkSeen = false;
  let settled = false;
  const finish = (outcome: StreamOutcome): void => {
    if (settled) return;
    settled = true;
    if (collecting) {
      text += decoder.decode();
      if (isSse) {
        for (const line of text.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data !== "" && data !== "[DONE]") tryRecordJson(data, provider);
        }
      } else {
        tryRecordJson(text, provider);
      }
    }
    onEnd({ outcome, provider });
  };
  // HWM 0: strictly demand-driven — nothing is pulled from the upstream
  // (through the watchdog) until the client pulls.
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            finish("completed");
            return;
          }
          if (!firstChunkSeen) {
            firstChunkSeen = true;
            if (options.startedAt !== undefined) {
              provider.timeToFirstTokenMs = Math.max(0, Date.now() - options.startedAt);
            }
            if (options.upstreamStartedAt !== undefined) {
              provider.upstreamTimeToFirstTokenMs = Math.max(
                0,
                Date.now() - options.upstreamStartedAt,
              );
            }
          }
          if (collecting) {
            if (text.length + value.byteLength <= MAX_METADATA_BODY_BYTES) {
              text += decoder.decode(value, { stream: true });
              if (isSse) {
                const lines = text.split(/\r?\n/);
                text = lines.pop() ?? "";
                for (const line of lines) {
                  if (!line.startsWith("data:")) continue;
                  const data = line.slice(5).trim();
                  if (data !== "" && data !== "[DONE]") tryRecordJson(data, provider);
                }
              }
            } else {
              collecting = false;
              text = "";
            }
          }
          controller.enqueue(value);
        } catch (err) {
          finish(outcomeFromError(err));
          controller.error(err);
        }
      },
      cancel(reason) {
        finish("cancelled");
        return reader.cancel(reason).catch(() => undefined);
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
}

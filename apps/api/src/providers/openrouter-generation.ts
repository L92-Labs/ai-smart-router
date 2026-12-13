/** Bounded, metadata-only OpenRouter generation enrichment (ADR-0016). */

export interface OpenRouterGenerationMetadata {
  providerName: string | null;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  actualMicrousd: number | null;
  latencyMs: number | null;
  generationMs: number | null;
  moderationMs: number | null;
  numFetches: number | null;
  router: string | null;
  upstreamId: string | null;
  serviceTier: string | null;
}

const GENERATION_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;
const MAX_METADATA_BYTES = 131_072;
const DEFAULT_RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000] as const;

interface GenerationFetchAttempt {
  metadata: OpenRouterGenerationMetadata | null;
  retryable: boolean;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (response.body === null) return null;
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_METADATA_BYTES) {
        await reader.cancel("generation metadata too large").catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return null;
  }
}

export function parseOpenRouterGeneration(value: unknown): OpenRouterGenerationMetadata | null {
  if (typeof value !== "object" || value === null) return null;
  const root = value as Record<string, unknown>;
  if (typeof root.data !== "object" || root.data === null) return null;
  const data = root.data as Record<string, unknown>;
  const totalCost = typeof data.total_cost === "number" && Number.isFinite(data.total_cost) && data.total_cost >= 0
    ? Math.round(data.total_cost * 1_000_000)
    : null;
  return {
    providerName: stringOrNull(data.provider_name),
    finishReason: stringOrNull(data.finish_reason),
    inputTokens: integerOrNull(data.native_tokens_prompt) ?? integerOrNull(data.tokens_prompt),
    outputTokens: integerOrNull(data.native_tokens_completion) ?? integerOrNull(data.tokens_completion),
    reasoningTokens: integerOrNull(data.native_tokens_reasoning),
    cacheReadTokens: integerOrNull(data.native_tokens_cached),
    actualMicrousd: totalCost,
    latencyMs: integerOrNull(data.latency),
    generationMs: integerOrNull(data.generation_time),
    moderationMs: integerOrNull(data.moderation_latency),
    numFetches: integerOrNull(data.num_fetches),
    router: stringOrNull(data.router),
    upstreamId: stringOrNull(data.upstream_id),
    serviceTier: stringOrNull(data.service_tier),
  };
}

async function fetchOpenRouterGenerationAttempt(
  apiKey: string,
  generationId: string,
  fetcher: typeof fetch = fetch,
): Promise<GenerationFetchAttempt> {
  if (!GENERATION_ID_RE.test(generationId) || apiKey.length === 0) {
    return { metadata: null, retryable: false };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetcher(
      `https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(generationId)}`,
      {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        metadata: null,
        retryable: response.status === 404 || response.status === 408 || response.status === 429 || response.status >= 500,
      };
    }
    const metadata = parseOpenRouterGeneration(await boundedJson(response));
    return { metadata, retryable: metadata === null };
  } catch {
    return { metadata: null, retryable: true };
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchOpenRouterGeneration(
  apiKey: string,
  generationId: string,
  fetcher: typeof fetch = fetch,
): Promise<OpenRouterGenerationMetadata | null> {
  return (await fetchOpenRouterGenerationAttempt(apiKey, generationId, fetcher)).metadata;
}

/**
 * OpenRouter generation records are eventually visible after the chat response.
 * Retry only transient misses, with a seven-second bounded backoff that fits the
 * Worker's background execution window.
 */
export async function fetchOpenRouterGenerationEventually(
  apiKey: string,
  generationId: string,
  options: {
    fetcher?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    retryDelaysMs?: readonly number[];
  } = {},
): Promise<OpenRouterGenerationMetadata | null> {
  const fetcher = options.fetcher ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  for (const delay of delays) {
    if (delay > 0) await sleep(delay);
    const attempt = await fetchOpenRouterGenerationAttempt(apiKey, generationId, fetcher);
    if (attempt.metadata !== null) return attempt.metadata;
    if (!attempt.retryable) return null;
  }
  return null;
}

/** Bounded shadow response consumption, validators, and usage accounting. */
import type { ChatCompletionRequest } from "@ai-smart-router/shared";
import type { CatalogEntry } from "../catalog/catalog";
import { catalogCostUsd } from "../catalog/catalog";
import { validateStructuredCompletion } from "../validators/structured";
import { SHADOW_CAPTURE_MAX_BYTES } from "./types";

export type ShadowReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "stream_error" };

export async function readShadowResponseCapped(response: Response): Promise<ShadowReadResult> {
  const body = response.body;
  if (body === null) return { ok: true, text: "" };
  const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch {
        return { ok: false, reason: "stream_error" };
      }
      if (result.done) return { ok: true, text: text + decoder.decode() };
      total += result.value.byteLength;
      if (total > SHADOW_CAPTURE_MAX_BYTES) {
        await reader.cancel("shadow response exceeds capture limit").catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      text += decoder.decode(result.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export function validateShadowBody(text: string, request: ChatCompletionRequest): boolean {
  if (request.response_format !== undefined) {
    return validateStructuredCompletion(text, request.response_format).ok;
  }
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null) return false;
    const choices = (body as { choices?: unknown }).choices;
    if (!Array.isArray(choices) || choices.length === 0) return false;
    const first: unknown = choices[0];
    return typeof first === "object" && first !== null && "message" in first;
  } catch {
    return false;
  }
}

interface Usage {
  promptTokens: number;
  completionTokens: number;
}

function parseUsage(text: string): Usage | null {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null) return null;
    const usage = (body as { usage?: unknown }).usage;
    if (typeof usage !== "object" || usage === null) return null;
    const prompt = (usage as { prompt_tokens?: unknown }).prompt_tokens;
    const completion = (usage as { completion_tokens?: unknown }).completion_tokens;
    if (
      typeof prompt !== "number" || !Number.isSafeInteger(prompt) || prompt < 0 ||
      typeof completion !== "number" || !Number.isSafeInteger(completion) || completion < 0
    ) return null;
    return { promptTokens: prompt, completionTokens: completion };
  } catch {
    return null;
  }
}

export function actualShadowCostMicrousd(
  text: string,
  entry: CatalogEntry,
  reservedMicrousd: number,
): number {
  const usage = parseUsage(text);
  if (usage === null) return reservedMicrousd;
  const usd = catalogCostUsd(entry, usage.promptTokens, usage.completionTokens);
  return Math.max(0, Math.ceil(usd * 1_000_000));
}

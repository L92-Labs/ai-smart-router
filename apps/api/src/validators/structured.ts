/**
 * Deterministic structured-output validation (Stage 2, ADR-0008 D8).
 *
 * Two layers, both pure and total:
 *   1. completion shape: the buffered non-streaming body must parse as
 *      JSON with `choices[0].message.content`;
 *   2. content: the content string must parse as JSON and satisfy the
 *      bounded JSON-Schema subset accepted by the shared schema
 *      (`type`, `properties`, `required`, `enum`, `items`,
 *      `additionalProperties`).
 *
 * Validation only ever DECIDES; the caller performs the bounded
 * pre-commit escalation. Streaming responses are never buffered or
 * validated here.
 */
import type { JsonSchemaSubset, ResponseFormat } from "@ai-smart-router/shared";

export type ValidationOutcome =
  | { ok: true }
  | { ok: false; reason: "body_not_json" | "shape" | "content_not_json" | "schema" };

/** Hard cap for buffered completions; larger bodies skip validation. */
export const MAX_VALIDATION_BUFFER_BYTES = 4 * 1024 * 1024;

/** Validate a buffered non-streaming completion body against the format. */
export function validateStructuredCompletion(
  bodyText: string,
  format: ResponseFormat,
): ValidationOutcome {
  let body: unknown;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    body = parsed;
  } catch {
    return { ok: false, reason: "body_not_json" };
  }
  if (typeof body !== "object" || body === null) return { ok: false, reason: "shape" };
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return { ok: false, reason: "shape" };
  const first: unknown = choices[0];
  if (typeof first !== "object" || first === null) return { ok: false, reason: "shape" };
  const content = (first as { message?: { content?: unknown } }).message?.content;
  if (typeof content !== "string") return { ok: false, reason: "shape" };

  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { ok: false, reason: "content_not_json" };
  }

  if (format.type === "json_schema") {
    return validateAgainstSchema(value, format.json_schema.schema)
      ? { ok: true }
      : { ok: false, reason: "schema" };
  }
  // json_object: any valid JSON *object*.
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ok: true }
    : { ok: false, reason: "schema" };
}

/** Deterministic validation against the bounded JSON-Schema subset. */
export function validateAgainstSchema(value: unknown, schema: JsonSchemaSubset): boolean {
  if (schema.enum !== undefined) {
    if (!schema.enum.some((option) => jsonEqual(option, value))) return false;
  }
  if (schema.type !== undefined && !typeMatches(value, schema.type)) return false;
  if (schema.type === "object" || schema.properties !== undefined) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    if (schema.required !== undefined) {
      for (const key of schema.required) {
        if (!(key in obj)) return false;
      }
    }
    if (schema.additionalProperties === false && schema.properties !== undefined) {
      for (const key of Object.keys(obj)) {
        if (!(key in schema.properties)) return false;
      }
    }
    if (schema.properties !== undefined) {
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (key in obj && !validateAgainstSchema(obj[key], sub)) return false;
      }
    }
    return true;
  }
  if (schema.type === "array" || schema.items !== undefined) {
    if (!Array.isArray(value)) return false;
    if (schema.items !== undefined) {
      for (const item of value) {
        if (!validateAgainstSchema(item, schema.items)) return false;
      }
    }
    return true;
  }
  return true;
}

function typeMatches(value: unknown, type: JsonSchemaSubset["type"]): boolean {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return a === b;
  return false;
}

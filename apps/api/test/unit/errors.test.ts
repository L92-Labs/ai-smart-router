import { describe, expect, it } from "vitest";
import { ROUTER_ERROR_STATUS } from "@ai-smart-router/shared";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HTTPError, RouterError, V1_FALLBACK_ERROR_BY_STATUS, v1Fallback } from "../../src/errors";

const status = (n: number): ContentfulStatusCode => n as ContentfulStatusCode;

describe("/v1 generic error fallback coherence", () => {
  it("maps every fallback entry to a code whose mapped status equals the HTTP status", () => {
    for (const [status, code] of Object.entries(V1_FALLBACK_ERROR_BY_STATUS)) {
      expect(ROUTER_ERROR_STATUS[code]).toBe(Number(status));
    }
  });

  it("derives an agreeing code/status pair for any HTTPError", () => {
    expect(v1Fallback(new HTTPError(status(404), "nope"))).toEqual({
      code: "router_not_found",
      status: 404,
    });
    expect(v1Fallback(new HTTPError(status(400), "bad"))).toEqual({
      code: "router_validation_failed",
      status: 400,
    });
    expect(v1Fallback(new HTTPError(status(413), "big"))).toEqual({
      code: "router_request_too_large",
      status: 413,
    });
  });

  it("coerces statuses with no router code to 500 internal, never a mismatched pair", () => {
    // 405 has no router code; the pair must fall back to a coherent
    // 500/router_internal_error instead of 405 + internal_error.
    expect(v1Fallback(new HTTPError(status(405), "method"))).toEqual({
      code: "router_internal_error",
      status: 500,
    });
    expect(v1Fallback(new HTTPError(status(409), "conflict"))).toEqual({
      code: "router_internal_error",
      status: 500,
    });
  });

  it("treats unknown errors as 500 internal", () => {
    expect(v1Fallback(new Error("boom"))).toEqual({ code: "router_internal_error", status: 500 });
    expect(v1Fallback(undefined)).toEqual({ code: "router_internal_error", status: 500 });
  });

  it("RouterError statuses always agree with the code map by construction", () => {
    const err = new RouterError("router_upstream_timeout", "x");
    expect(err.status).toBe(ROUTER_ERROR_STATUS.router_upstream_timeout);
  });
});

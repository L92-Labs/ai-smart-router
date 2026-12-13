import { describe, expect, it } from "vitest";
import {
  UpstreamCallError,
  isRetryableUpstreamFailure,
  isRetryableUpstreamStatus,
} from "../../src/providers/types";
import { RouterError } from "../../src/errors";

describe("upstream failure classification", () => {
  it("classifies exactly the decided retryable status set", () => {
    const retryable = [408, 429, 500, 502, 503, 504];
    const notRetryable = [400, 401, 403, 404, 409, 413, 422, 501, 200, 301];
    for (const status of retryable) {
      expect(isRetryableUpstreamStatus(status), `status ${status}`).toBe(true);
    }
    for (const status of notRetryable) {
      expect(isRetryableUpstreamStatus(status), `status ${status}`).toBe(false);
    }
  });

  it("marks upstream call errors retryable only per classification", () => {
    const retryable = new UpstreamCallError("router_upstream_failure", "x", {
      upstreamStatus: 503,
      retryable: true,
    });
    const fatal = new UpstreamCallError("router_upstream_failure", "x", {
      upstreamStatus: 401,
      retryable: false,
    });
    const timeout = new UpstreamCallError("router_upstream_timeout", "x", {
      retryable: true,
    });
    expect(isRetryableUpstreamFailure(retryable)).toBe(true);
    expect(isRetryableUpstreamFailure(timeout)).toBe(true);
    expect(isRetryableUpstreamFailure(fatal)).toBe(false);
    // Non-upstream errors are NEVER retryable, whatever their shape.
    expect(isRetryableUpstreamFailure(new RouterError("router_policy_denied", "x"))).toBe(false);
    expect(isRetryableUpstreamFailure(new Error("router_upstream_failure fake"))).toBe(false);
    expect(isRetryableUpstreamFailure(undefined)).toBe(false);
    expect(isRetryableUpstreamFailure("string")).toBe(false);
  });

  it("is an UpstreamCallError a RouterError with a stable envelope status", () => {
    const err = new UpstreamCallError("router_upstream_failure", "safe message", {
      upstreamStatus: 500,
      retryable: true,
    });
    expect(err).toBeInstanceOf(RouterError);
    expect(err.status).toBe(502);
    expect(err.upstreamStatus).toBe(500);
  });
});

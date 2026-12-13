/**
 * Typed HTTP errors and a Hono `onError` handler.
 *
 * Routes throw {@link HTTPError} for expected failure modes; the handler
 * converts any thrown error into a stable JSON envelope and logs it.
 * Stack traces are never leaked to clients — only the message and code
 * attached to the error are reflected, and only for {@link HTTPError}.
 */
import type { ErrorHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  ROUTER_ERROR_STATUS,
  ROUTER_HEADERS,
  type RouterErrorEnvelope,
  type RouterErrorCode,
} from "@ai-smart-router/shared";
import type { AppContext } from "./middleware";
import { logger, requestId } from "./logger";

/** True for every path served by the /v1 router surface. */
export function isV1Path(path: string): boolean {
  return path === "/v1" || path.startsWith("/v1/");
}

/** Stable router error envelope (TRD §5). */
export function routerEnvelope(
  code: RouterErrorCode,
  message: string,
  requestIdValue: string,
): RouterErrorEnvelope {
  return { error: { type: "router_error", code, message, request_id: requestIdValue } };
}

/** Stable machine-readable codes derived from status. */
export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "method_not_allowed"
  | "conflict"
  | "service_unavailable"
  | "internal_error";

function statusToCode(status: number): ErrorCode {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 405:
      return "method_not_allowed";
    case 409:
      return "conflict";
    case 503:
      return "service_unavailable";
    default:
      return "internal_error";
  }
}

/**
 * Application-level HTTP error. Throw from any route to short-circuit
 * with a structured response.
 */
export class HTTPError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(
    readonly status: ContentfulStatusCode,
    message: string,
    opts: { code?: ErrorCode; details?: unknown } = {},
  ) {
    super(message);
    this.name = "HTTPError";
    this.code = opts.code ?? statusToCode(status);
    this.details = opts.details;
  }
}

/** Convenience constructors for the most common error shapes. */
export const badRequest = (message: string, details?: unknown): HTTPError =>
  new HTTPError(400, message, { details });
export const notFound = (message = "not found"): HTTPError =>
  new HTTPError(404, message);
export const serviceUnavailable = (message: string, details?: unknown): HTTPError =>
  new HTTPError(503, message, { details });

/** Typed error for the /v1 router surface. Carries a stable code from
 * `ROUTER_ERROR_CODES`; the HTTP status is derived from the code map so
 * codes and statuses can never drift apart. Messages must be static and
 * safe — provider details never ride along.
 */
export class RouterError extends Error {
  readonly code: RouterErrorCode;
  readonly status: number;
  readonly details?: ReadonlyArray<{ path: string; code: string }>;

  constructor(
    code: RouterErrorCode,
    message: string,
    details?: ReadonlyArray<{ path: string; code: string }>,
  ) {
    super(message);
    this.name = "RouterError";
    this.code = code;
    this.status = ROUTER_ERROR_STATUS[code];
    this.details = details;
  }
}

interface ErrorEnvelope {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
  };
}

/**
 * /v1 mapping for generic (non-RouterError) failures. Every entry
 * satisfies ROUTER_ERROR_STATUS[code] === status, so the returned code
 * can never disagree with the HTTP status; statuses with no router code
 * (405, 409, …) coerce to 500 + router_internal_error rather than
 * emitting a mismatched pair.
 */
export const V1_FALLBACK_ERROR_BY_STATUS: Readonly<Record<number, RouterErrorCode>> = {
  400: "router_validation_failed",
  401: "router_auth_invalid",
  403: "router_policy_denied",
  404: "router_not_found",
  413: "router_request_too_large",
  429: "router_budget_exceeded",
  500: "router_internal_error",
  501: "router_endpoint_unsupported",
  502: "router_upstream_failure",
  503: "router_config_error",
  504: "router_upstream_timeout",
};

/** Code/status pair for an unexpected error on the /v1 surface. */
export function v1Fallback(err: unknown): { code: RouterErrorCode; status: number } {
  const status = err instanceof HTTPError ? (err.status as number) : 500;
  const code = V1_FALLBACK_ERROR_BY_STATUS[status];
  if (code !== undefined && ROUTER_ERROR_STATUS[code] === status) {
    return { code, status };
  }
  return { code: "router_internal_error", status: 500 };
}

/**
 * Hono error handler. On /v1 paths every failure — typed or unexpected —
 * becomes the stable router envelope with the request id, so callers
 * never see a differently-shaped error. Anything unknown is logged at
 * error level and returned as a generic 500 so internal details never
 * reach the client.
 */
export const errorHandler: ErrorHandler<AppContext> = (err, c) => {
  if (err instanceof RouterError) {
    logger.warn(c, "router_error", { code: err.code, status: err.status });
    if (err.status === 401) {
      c.header("WWW-Authenticate", 'Bearer realm="ai-smart-router"');
    }
    c.header(ROUTER_HEADERS.requestId, requestId(c));
    const body: RouterErrorEnvelope = {
      error: {
        type: "router_error",
        code: err.code,
        message: err.message,
        request_id: requestId(c),
        ...(err.details === undefined ? null : { details: err.details }),
      },
    };
    return c.json(body, err.status as ContentfulStatusCode);
  }

  const isV1 = isV1Path(c.req.path);
  const status = err instanceof HTTPError ? err.status : 500;

  logger.error(c, "unhandled_error", {
    path: c.req.path,
    status,
    name: err.name,
    message: err.message,
    stack: err.stack,
  });

  if (isV1) {
    // The /v1 surface only speaks the router envelope, and the code it
    // returns must always agree with the HTTP status.
    c.header(ROUTER_HEADERS.requestId, requestId(c));
    const { code, status: v1Status } = v1Fallback(err);
    const body: RouterErrorEnvelope = {
      error: { type: "router_error", code, message: "internal error", request_id: requestId(c) },
    };
    return c.json(body, v1Status as ContentfulStatusCode);
  }

  if (err instanceof HTTPError) {
    logger.warn(c, "http_error", {
      status: err.status,
      code: err.code,
      message: err.message,
    });
    const body: ErrorEnvelope = {
      ok: false,
      error: {
        code: err.code,
        message: err.message,
        ...(err.details === undefined ? null : { details: err.details }),
      },
    };
    return c.json(body, err.status);
  }

  const body: ErrorEnvelope = {
    ok: false,
    error: { code: "internal_error", message: "internal error" },
  };
  return c.json(body, 500);
};

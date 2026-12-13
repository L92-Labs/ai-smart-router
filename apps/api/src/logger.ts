import type { Context } from "hono";
import type { AppContext } from "./middleware";
import { createLogger } from "../../../.agent-platform/runtime/logging.js";
export type { LogLevel, LogFields } from "../../../.agent-platform/runtime/logging.js";

export const REQUEST_ID_VAR = "requestId" as const;
export function requestId(c: Context<AppContext>): string {
  const value = c.get(REQUEST_ID_VAR);
  return typeof value === "string" ? value : "unknown";
}
export const logger = createLogger(requestId);

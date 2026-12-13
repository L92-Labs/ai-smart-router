/**
 * Root route: public greeting. The `ai-smart-router` token is preserved
 * verbatim so the renderer substitutes the configured project name.
 */
import { Hono } from "hono";
import type { AppContext } from "../middleware";
import { logger } from "../logger";

export const root = new Hono<AppContext>();

root.get("/", (c) => {
  logger.info(c, "greeting");
  return c.json({
    ok: true,
    message: "Hello from ai-smart-router API",
  });
});

/**
 * Shape of the messages returned by the ai-smart-router API.
 * Shared between the Hono backend and the Next.js frontend.
 */
export type ApiMessage = {
  ok: boolean;
  message: string;
};

export * from "./router";

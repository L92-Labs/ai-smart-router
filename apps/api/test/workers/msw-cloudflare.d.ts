declare module "@msw/cloudflare" {
  import type { RequestHandler } from "msw";

  interface CloudflareNetwork {
    enable(): void;
    disable(): void;
    resetHandlers(...handlers: RequestHandler[]): void;
    use(...handlers: RequestHandler[]): void;
  }

  export function setupNetwork(): CloudflareNetwork;
}

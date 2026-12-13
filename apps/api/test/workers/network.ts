import { setupNetwork } from "@msw/cloudflare";

// Shared MSW network mock for the workerd runtime (CF docs:
// "Mock outbound requests", @cloudflare/vitest-plugin + @msw/cloudflare).
export const network = setupNetwork();

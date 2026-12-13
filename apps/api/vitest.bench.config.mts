import { defineConfig } from "vitest/config";

// Router-overhead load benchmark (ADR-0007): runs only via
// `pnpm bench` (`vitest run --config vitest.bench.config.mts`), never in
// the default `pnpm test` run, so CI unit/integration suites stay free
// of wall-clock-sensitive assertions.
export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": new URL("./test/stubs/cloudflare-workers.ts", import.meta.url)
        .pathname,
    },
  },
  test: {
    include: ["test/bench/**/*.test.ts"],
    environment: "node",
    testTimeout: 300_000,
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // workerd-only runtime module: map to a test stub so importing the
      // Worker entrypoint (which re-exports the Stage-5 Workflow class)
      // works under the Node environment. Types still come from
      // @cloudflare/workers-types.
      "cloudflare:workers": new URL("./test/stubs/cloudflare-workers.ts", import.meta.url)
        .pathname,
    },
  },
  test: {
    include: ["test/unit/**/*.test.ts", "test/integration/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "json", "json-summary"],
      reportsDirectory: "coverage/node",
    },
  },
});

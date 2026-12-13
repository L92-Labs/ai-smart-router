import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// The Stage-1 DDL, injected as a build-time constant: workerd tests
// cannot touch the filesystem, and `?raw` imports of paths outside the
// test root are not resolvable by the plugin's module runner. Resolved
// from cwd (this config always runs from apps/api via package scripts;
// `import.meta.url` is unreliable because Vite bundles the config to a
// temp file before executing it).
const stage1MigrationSql = readFileSync(
  new URL("../../migrations/0001_stage1_init.sql", `file://${process.cwd()}/`),
  "utf8",
);
const stage2MigrationSql = readFileSync(
  new URL("../../migrations/0002_stage2_policy.sql", `file://${process.cwd()}/`),
  "utf8",
);
const stage3MigrationSql = readFileSync(
  new URL("../../migrations/0003_stage3_shadow_evaluation.sql", `file://${process.cwd()}/`),
  "utf8",
);
const stage4MigrationSql = readFileSync(
  new URL("../../migrations/0004_stage4_control_plane.sql", `file://${process.cwd()}/`),
  "utf8",
);
const stage5MigrationSql = readFileSync(
  new URL("../../migrations/0005_stage5_adaptive_routing.sql", `file://${process.cwd()}/`),
  "utf8",
);
const accessMigrationSql = readFileSync(
  new URL("../../migrations/0012_access_organizations.sql", `file://${process.cwd()}/`),
  "utf8",
);

// Workers-runtime smoke/contract suite (ADR-0007): runs test files
// inside workerd via the official Cloudflare Vitest integration, with
// bindings taken from wrangler.jsonc (env `dev`). The miniflare
// bindings below override the gateway id and provide runtime secrets with
// test-only values so the real
// adapter can run against an MSW-mocked AI Gateway — never a live or
// paid provider. Compatible with the pinned Vitest 4.1.x per the
// plugin's peer range (verified 2026-08-27).
export default defineConfig({
  define: {
    __POOL_MIGRATION_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0014_demo_model_pools.sql", `file://${process.cwd()}/`), "utf8")),
    __PROJECT_DEFAULT_POOL_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0015_project_default_pool.sql", `file://${process.cwd()}/`), "utf8")),
    __ACTIVITY_POOL_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0016_activity_pool.sql", `file://${process.cwd()}/`), "utf8")),
    __ADAPTIVE_OBSERVATION_POOL_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0017_adaptive_observation_pool.sql", `file://${process.cwd()}/`), "utf8")),
    __EXPERIMENT_POOL_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0018_experiment_pool.sql", `file://${process.cwd()}/`), "utf8")),
    __ADAPTIVE_RUN_POOL_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0019_adaptive_run_pool.sql", `file://${process.cwd()}/`), "utf8")),
    __MODEL_POOL_PROMOTIONS_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0020_model_pool_promotions.sql", `file://${process.cwd()}/`), "utf8")),
    __ADAPTIVE_POOL_DEPLOYMENTS_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0021_adaptive_pool_deployment_heads.sql", `file://${process.cwd()}/`), "utf8")),
    __ADAPTIVE_OUTCOME_POOL_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0022_adaptive_outcome_pool.sql", `file://${process.cwd()}/`), "utf8")),
    __ADAPTIVE_POOL_OBSERVATIONS_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0023_adaptive_pool_observations.sql", `file://${process.cwd()}/`), "utf8")),
    __ADAPTIVE_POOL_SERVING_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0024_adaptive_pool_serving_lifecycle.sql", `file://${process.cwd()}/`), "utf8")),
    __ADAPTIVE_POOL_ROLLOUT_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0025_adaptive_pool_rollouts.sql", `file://${process.cwd()}/`), "utf8")),
    __ACTIVITY_BASE_SQL__: JSON.stringify(readFileSync(new URL("../../migrations/0006_request_activity.sql", `file://${process.cwd()}/`), "utf8")),
    __STAGE1_MIGRATION_SQL__: JSON.stringify(stage1MigrationSql),
    __STAGE2_MIGRATION_SQL__: JSON.stringify(stage2MigrationSql),
    __STAGE3_MIGRATION_SQL__: JSON.stringify(stage3MigrationSql),
    __STAGE4_MIGRATION_SQL__: JSON.stringify(stage4MigrationSql),
    __STAGE5_MIGRATION_SQL__: JSON.stringify(stage5MigrationSql),
    __ACCESS_MIGRATION_SQL__: JSON.stringify(accessMigrationSql),
  },
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      main: "./src/index.ts",
      wrangler: { configPath: "./wrangler.jsonc", environment: "dev" },
      miniflare: {
        compatibilityFlags: ["nodejs_compat"],
        compatibilityDate: "2026-08-27",
        bindings: {
          CF_GATEWAY_ID: "test-gateway",
          ROUTER_LIVE_LEARNING: "on",
          ROUTER_JEV_MODE: "off",
          ROUTER_JEV_PROJECTS: "",
          OPENROUTER_API_KEY: "test-only-openrouter-key",
          ROUTER_DERIVATION_KEY: "test-only-derivation-key",
          SHADOW_CONTENT_KEY: "test-only-shadow-content-key",
          ROUTER_UPSTREAM_TOTAL_TIMEOUT_MS: "5000",
          ROUTER_UPSTREAM_FIRST_BYTE_TIMEOUT_MS: "2000",
          ROUTER_UPSTREAM_IDLE_TIMEOUT_MS: "1000",
        },
      },
    }),
  ],
  test: {
    include: ["test/workers/**/*.test.ts"],
    setupFiles: ["test/workers/setup.ts"],
    testTimeout: 30_000,
    // Serialize real local D1/workflow fixtures; no remote sessions are started.
    fileParallelism: false,
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "json", "json-summary"],
      reportsDirectory: "coverage/workerd",
    },
  },
});

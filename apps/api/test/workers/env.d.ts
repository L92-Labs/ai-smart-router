/// <reference types="@cloudflare/vitest-plugin/types" />

declare module "*?raw" {
  const content: string;
  export default content;
}

declare const __STAGE1_MIGRATION_SQL__: string;
declare const __POOL_MIGRATION_SQL__: string;
declare const __PROJECT_DEFAULT_POOL_SQL__: string;
declare const __ACTIVITY_BASE_SQL__: string;
declare const __ACTIVITY_POOL_SQL__: string;
declare const __STAGE2_MIGRATION_SQL__: string;
declare const __STAGE3_MIGRATION_SQL__: string;
declare const __STAGE4_MIGRATION_SQL__: string;
declare const __STAGE5_MIGRATION_SQL__: string;
declare const __ADAPTIVE_OBSERVATION_POOL_SQL__: string;
declare const __EXPERIMENT_POOL_SQL__: string;
declare const __ADAPTIVE_RUN_POOL_SQL__: string;
declare const __MODEL_POOL_PROMOTIONS_SQL__: string;
declare const __ADAPTIVE_POOL_DEPLOYMENTS_SQL__: string;
declare const __ADAPTIVE_OUTCOME_POOL_SQL__: string;
declare const __ADAPTIVE_POOL_OBSERVATIONS_SQL__: string;
declare const __ADAPTIVE_POOL_SERVING_SQL__: string;
declare const __ADAPTIVE_POOL_ROLLOUT_SQL__: string;
declare const __ACCESS_MIGRATION_SQL__: string;

// ESLint for the API Worker: type-aware typescript-eslint (recommended,
// type-checked) on all TS. `no-floating-promises` is enforced so every
// promise is awaited, returned, voided, or routed through `waitUntil`.
// Relaxed only where tests legitimately use non-null assertions.
// Kept dependency-light and Cloudflare-only (TRD §14).
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      ".wrangler/**",
      "coverage/**",
      "node_modules/**",
      "worker-configuration.d.ts",
    ],
  },
  {
    files: ["src/**/*.ts", "test/**/*.ts", "*.mts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      // Test fakes implement Promise-returning interfaces (KV, R2, D1)
      // with synchronous bodies; forcing `await` there adds nothing.
      "@typescript-eslint/require-await": "off",
    },
  },
);

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/harness/**/*.test.ts"],
    testTimeout: 20000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "json", "lcov"],
      include: ["scripts/harness/**/*.ts"],
      exclude: [
        "scripts/harness/**/*.test.ts",
        "scripts/harness/__tests__/**",
        "scripts/harness/cli.ts",
      ],
      thresholds: {
        lines: 61,
        statements: 61,
        functions: 61,
        branches: 61,
      },
    },
  },
});

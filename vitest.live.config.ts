import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/live/**/*.test.ts", "test/*-adapter.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 120_000,
    setupFiles: ["test/live/spend-guard.setup.ts"],
    globals: true,
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    setupFiles: ["tests/setup.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // jsdom UI suites and real `git` spawns take 4-8s each on Windows under parallel workers;
    // the 5s default produced false timeouts that left slots mounted and cascaded into other tests.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});

import { defineConfig } from "vitest/config";

// Only this package's tests: scripts/spike (T0) keeps its own workspace and test run.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
});

import { configDefaults, defineConfig } from "vitest/config";

// `pnpm test`: offline unit tests only. The Sepolia-fork integration test runs with `pnpm test:fork`.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "test/fork/**"],
  },
});

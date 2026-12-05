import { defineConfig } from "vitest/config";

// `pnpm test:fork`: starts anvil on a Sepolia fork (SEPOLIA_RPC_URL from the root .env, else a public RPC).
export default defineConfig({
  test: {
    include: ["test/fork/**/*.test.ts"],
    testTimeout: 180_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});

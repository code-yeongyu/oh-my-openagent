import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: "test/global-setup.ts",
    // Many tests start engines and kernels as real processes, which takes a hosted ARM64 Windows more than 5 seconds.
    testTimeout: 30_000,
    reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
  },
})

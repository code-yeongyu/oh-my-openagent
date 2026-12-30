import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: "test/global-setup.ts",
    // Only for a hang: a test starts engines and Python, which takes seconds on a loaded Windows machine.
    testTimeout: 30_000,
    reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
  },
})

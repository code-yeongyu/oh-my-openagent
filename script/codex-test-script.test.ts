/// <reference types="bun-types" />

import { Glob } from "bun"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const packageManifestPath = new URL("../package.json", import.meta.url)

describe("Codex compatibility test script", () => {
  test("runs the vendored LSP package tests after building its package", () => {
    // #given
    const testCodexScript = JSON.parse(readFileSync(packageManifestPath, "utf8")).scripts?.["test:codex"] ?? ""

    // #when
    const lspBuildIndex = testCodexScript.indexOf("bun run build:lsp-tools-mcp")
    const lspTestIndex = testCodexScript.indexOf("npm --prefix packages/lsp-tools-mcp test")
    const testsLspAfterBuild = lspBuildIndex >= 0 && lspTestIndex > lspBuildIndex

    // #then
    expect(testsLspAfterBuild, "test:codex must run the vendored LSP package test suite after building it").toBe(true)
  })

  test("builds lsp-daemon before installer tests copy packaged runtimes", () => {
    // #given
    const testCodexScript = JSON.parse(readFileSync(packageManifestPath, "utf8")).scripts?.["test:codex"] ?? ""

    // #when
    const lspDaemonBuildIndex = testCodexScript.indexOf("bun run build:lsp-daemon")
    const pluginBuildIndex = testCodexScript.indexOf("bun run --cwd packages/omo-codex/plugin build")
    const installerTestIndex = testCodexScript.indexOf("packages/omo-codex/src/install/install-codex-packaged.test.ts")
    const buildsLspDaemonBeforePluginAndInstallerTests =
      lspDaemonBuildIndex >= 0 && pluginBuildIndex > lspDaemonBuildIndex && installerTestIndex > lspDaemonBuildIndex

    // #then
    expect(
      buildsLspDaemonBeforePluginAndInstallerTests,
      "test:codex must build lsp-daemon before plugin build and installer tests assert packaged runtime files",
    ).toBe(true)
  })

  test("builds git-bash MCP before installer tests copy packaged runtimes", () => {
    // #given
    const testCodexScript = JSON.parse(readFileSync(packageManifestPath, "utf8")).scripts?.["test:codex"] ?? ""

    // #when
    const gitBashBuildIndex = testCodexScript.indexOf("bun run build:git-bash-mcp")
    const installerTestIndex = testCodexScript.indexOf("packages/omo-codex/src/install/install-codex-packaged.test.ts")
    const buildsGitBashBeforeInstallerTests = gitBashBuildIndex >= 0 && installerTestIndex > gitBashBuildIndex

    // #then
    expect(
      buildsGitBashBeforeInstallerTests,
      "test:codex must build git-bash-mcp before installer tests assert packaged runtime files",
    ).toBe(true)
  })

  // #17658: the root `bun test` skips this directory, so a suite the script does not reach runs nowhere.
  test("runs every installer suite in packages/omo-codex/scripts", () => {
    // #given
    const testCodexScript: string = JSON.parse(readFileSync(packageManifestPath, "utf8")).scripts?.["test:codex"] ?? ""
    const matching = (pattern: string) => [
      ...new Glob(pattern).scanSync({ cwd: fileURLToPath(new URL("..", import.meta.url)) }),
    ]

    // #when each `node --test` operand is expanded the way the shell expands it
    const operands = testCodexScript
      .split("&&")
      .map((command) => command.trim().split(/\s+/))
      .filter(([runtime, flag]) => runtime === "node" && flag === "--test")
      .flatMap(([, , ...rest]) => rest)
    const reached = new Set(operands.flatMap(matching))

    // #then
    const suites = matching("packages/omo-codex/scripts/*.test.mjs")
    expect(suites).not.toEqual([])
    expect(suites.filter((suite) => !reached.has(suite)).toSorted()).toEqual([])
  })
})

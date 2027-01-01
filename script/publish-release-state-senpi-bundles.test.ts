/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const repoRoot = join(import.meta.dir, "..")
const buildCore: unknown = await import(
  pathToFileURL(join(repoRoot, "packages/omo-senpi/plugin/scripts/build-extension-core.mjs")).href
)

function bundleOutputs(): string[] {
  if (
    typeof buildCore !== "object" ||
    buildCore === null ||
    !("resolveOutputs" in buildCore) ||
    typeof buildCore.resolveOutputs !== "function"
  ) {
    throw new Error("build-extension-core.mjs no longer exports resolveOutputs")
  }
  const outputs: unknown = buildCore.resolveOutputs({})
  if (typeof outputs !== "object" || outputs === null) throw new Error("resolveOutputs returned no output map")
  return Object.values(outputs)
    .filter((path): path is string => typeof path === "string")
    .map((path) => relative(repoRoot, path).split(sep).join("/"))
}
// The stamp procedure both the stamp on the release source and the pinned landing (#15513) run.
const stampProcedure = readFileSync(join(repoRoot, ".github", "scripts", "release-state-stamp.sh"), "utf8")
  .split("\n")
  .map((line) => line.trim())
const senpiStaging = stampProcedure.filter((line) =>
  /^git add .*packages\/omo-senpi\/plugin\/(extensions|runtime)/.test(line),
)

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state staging of the committed Senpi bundles", () => {
  test("stages every bundle build-extension.mjs rewrites, and no gitignored staged runtime", () => {
    const outputs = bundleOutputs()
    // #16465: the omo-sdk chunks are named for the build stamp, so a version bump renames every one: the stamp must
    // stage the old chunk's deletion and the new chunk's addition.
    const oldChunk = "packages/omo-senpi/plugin/runtime/omo-sdk/chunk-062nfk8x-QkFqwr-b5FxdPU-9.js"
    const newChunk = "packages/omo-senpi/plugin/runtime/omo-sdk/chunk-062nfk8x-PO2Ft8t7bcaMXp5P.js"
    const root = mkdtempSync(join(tmpdir(), "omo-release-state-"))
    try {
      git(root, "init", "-q")
      writeFileSync(join(root, ".gitignore"), "packages/omo-senpi/plugin/runtime/lsp-daemon/\n")
      for (const path of [...outputs, oldChunk]) {
        mkdirSync(join(root, dirname(path)), { recursive: true })
        writeFileSync(join(root, path), "before\n")
      }
      git(root, "add", "-A")
      git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base")
      for (const path of outputs) writeFileSync(join(root, path), "after version stamp\n")
      rmSync(join(root, oldChunk))
      writeFileSync(join(root, newChunk), "after version stamp\n")
      const ignoredRuntime = "packages/omo-senpi/plugin/runtime/lsp-daemon/dist/cli.js"
      mkdirSync(join(root, dirname(ignoredRuntime)), { recursive: true })
      writeFileSync(join(root, ignoredRuntime), "staged runtime\n")

      const result = spawnSync("bash", ["-e", "-c", senpiStaging.join("\n")], { cwd: root, encoding: "utf8" })

      expect(result.status, result.stderr).toBe(0)
      const staged = git(root, "diff", "--cached", "--name-only").trim().split("\n")
      expect(staged.sort()).toEqual([...outputs, oldChunk, newChunk].sort())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // Release contract (#16464): the traced bundle-inputs map names the omo-sdk chunks a bump renames, so the stamp must
  // retrace it after every bundle build it reads and stage it, or the release-state PR fails bundle-inputs:check. The
  // trace runs `build-extension --check`, which requires every output in the git index (#9568), so it also follows the
  // staging of the renamed chunks (5.1.106 run 48666763738).
  test("retraces the bundle-inputs map after the bundle builds and the chunk staging, and stages it", () => {
    const at = (pattern: RegExp) => stampProcedure.findIndex((line) => pattern.test(line))
    const trace = at(/^node packages\/omo-senpi\/plugin\/scripts\/bundle-inputs\.mjs$/)
    expect(trace).toBeGreaterThan(at(/^node packages\/omo-senpi\/plugin\/scripts\/build-extension\.mjs$/))
    expect(trace).toBeGreaterThan(at(/^bun run build:codex-install$/))
    expect(trace).toBeGreaterThan(at(/^bun script\/build-remote-sdk\.ts$/))
    expect(trace).toBeGreaterThan(at(/^git add packages\/omo-senpi\/plugin\/runtime\/omo-sdk$/))
    expect(trace).toBeGreaterThan(at(/^git add -f packages\/omo-senpi\/plugin\/extensions$/))
    expect(at(/^git add packages\/omo-senpi\/bundle-inputs\.json$/)).toBeGreaterThan(trace)
  })

  // build-extension.mjs copies remote-sdk.generated.js into plugin/runtime/remote-sdk/sdk.js: built the other way round,
  // the stamp would commit the last version's copy.
  test("rebuilds the Remote SDK before the bundles that copy it", () => {
    const at = (pattern: RegExp) => stampProcedure.findIndex((line) => pattern.test(line))
    const sdk = at(/^bun script\/build-remote-sdk\.ts$/)
    expect(sdk).toBeGreaterThan(at(/packages\/omo-native\/package\.json > tmp\.json/))
    expect(at(/^node packages\/omo-senpi\/plugin\/scripts\/build-extension\.mjs$/)).toBeGreaterThan(sdk)
  })

  // Release contract (#12046): the service-auth bundle inlines packages/omo-native/package.json's
  // version, so the release commit must rebuild it after the bump and stage it, or the release-state
  // PR fails build-service-auth.test.ts as stale.
  test("rebuilds the service-auth bundle after the version bump and stages it", () => {
    const bundle = "packages/omo-native/bin/lib/service-auth.generated.js"
    const lines = stampProcedure
    const bump = lines.findIndex((line) => line.includes("packages/omo-native/package.json > tmp.json"))
    const build = lines.findIndex((line) => /^bun (run )?script\/build-service-auth\.ts\b/.test(line))
    expect(bump).toBeGreaterThanOrEqual(0)
    expect(build).toBeGreaterThan(bump)

    const root = mkdtempSync(join(tmpdir(), "omo-release-state-"))
    try {
      git(root, "init", "-q")
      mkdirSync(join(root, dirname(bundle)), { recursive: true })
      writeFileSync(join(root, bundle), "version 1\n")
      git(root, "add", "-A")
      git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base")
      writeFileSync(join(root, bundle), "version 2\n")
      const staging = lines.filter((line) => /^git add\b/.test(line) && line.includes("packages/omo-native/bin"))

      const result = spawnSync("bash", ["-e", "-c", staging.join("\n")], { cwd: root, encoding: "utf8" })

      expect(result.status, result.stderr).toBe(0)
      expect(git(root, "diff", "--cached", "--name-only").trim()).toBe(bundle)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

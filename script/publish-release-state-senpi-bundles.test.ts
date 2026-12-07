/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { REGENERABLE_DEV_ARTIFACTS } from "./regenerable-dev-artifacts.mjs"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const repoRoot = join(import.meta.dir, "..")
// The stamp procedure both the stamp on the release source and the pinned landing (#15513) run.
const rawStampProcedure = readFileSync(join(repoRoot, ".github", "scripts", "release-state-stamp.sh"), "utf8").split("\n")
const stampProcedure = rawStampProcedure
  .map((line) => line.trim())
const nativeStaging = stampProcedure.filter((line) => /^git add -u packages\/omo-native\/bin\/lib$/.test(line))
const artifactPaths = REGENERABLE_DEV_ARTIFACTS.map((path) =>
  path.endsWith("/") ? `${path}release-fixture.js` : path,
)
artifactPaths.push("packages/omo-codex/scripts/install-dist/install-local.mjs")
const legacyStagingStart = rawStampProcedure.findIndex((line) => line.trim().startsWith("if ! git cat-file -e"))
const legacyStagingEnd = rawStampProcedure.findIndex((line, index) => index > legacyStagingStart && line.trim() === "fi")
if (legacyStagingStart < 0 || legacyStagingEnd < legacyStagingStart)
  throw new Error("release stamp has no bounded legacy-artifact staging block")
const legacyStaging = rawStampProcedure.slice(legacyStagingStart - 1, legacyStagingEnd + 1).join("\n")
const unguardedArtifactStaging = rawStampProcedure.filter(
  (line, index) =>
    /^  git add\b/.test(line) &&
    (index < legacyStagingStart || index > legacyStagingEnd) &&
    REGENERABLE_DEV_ARTIFACTS.some((path) => line.includes(path.endsWith("/") ? path.slice(0, -1) : path)),
)

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state staging of generated artifacts", () => {
  test("skips legacy artifact staging after cutover while staging Native outputs", () => {
    expect(unguardedArtifactStaging).toEqual([])
    const nativeOutputs = [
      "packages/omo-native/bin/lib/service-auth.generated.js",
      "packages/omo-native/bin/lib/remote-sdk.generated.js",
      "packages/omo-native/bin/lib/omo-sdk.generated.js",
    ]
    const outputs = [...artifactPaths, ...nativeOutputs]
    const root = mkdtempSync(join(tmpdir(), "omo-release-state-"))
    try {
      git(root, "init", "-q")
      mkdirSync(join(root, "script"), { recursive: true })
      writeFileSync(join(root, "script", "regenerable-dev-artifacts.mjs"), "export {}\n")
      for (const path of outputs) {
        mkdirSync(join(root, dirname(path)), { recursive: true })
        writeFileSync(join(root, path), "before\n")
      }
      git(root, "add", "-A")
      git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base")
      for (const path of outputs) writeFileSync(join(root, path), "after version stamp\n")
      const result = spawnSync("bash", ["-e", "-c", `${legacyStaging}\n${nativeStaging.join("\n")}`], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, RELEASE_STATE_BASE_SHA: "HEAD", policy_helper: join(root, "script/regenerable-dev-artifacts.mjs") },
      })

      expect(result.status, result.stderr).toBe(0)
      const staged = git(root, "diff", "--cached", "--name-only")
        .trim()
        .split("\n")
        .filter(Boolean)
      expect(staged.sort()).toEqual([...nativeOutputs].sort())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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

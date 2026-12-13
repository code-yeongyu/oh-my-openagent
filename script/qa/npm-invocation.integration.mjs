// Run explicitly with Node, the runtime used by the payload verifiers.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { npmSpawnOptions } from "../npm-invocation.mjs"
import { parseNpmPackPaths } from "../npm-pack-paths.mjs"

test("the platform spawn options resolve npm and return its version", () => {
  const version = execFileSync("npm", ["--version"], { encoding: "utf8", ...npmSpawnOptions() })

  assert.match(version.trim(), /^\d+\.\d+\.\d+/)
})

test("npm pack --dry-run --json reports the fixture package and its manifest", (t) => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "omo-npm-pack-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "omo-pack-probe", version: "1.0.0", private: true }))

  // when
  const stdout = execFileSync(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline", "--no-update-notifier"],
    {
      cwd,
      encoding: "utf8",
      ...npmSpawnOptions(),
    },
  )

  // then
  assert.ok(parseNpmPackPaths(stdout).includes("package.json"))
  assert.match(stdout, /omo-pack-probe/)
})

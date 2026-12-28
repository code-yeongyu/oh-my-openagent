import { spawnSync } from "node:child_process"
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { npmSpawnOptions } from "./npm-invocation.mjs"

const PLUGIN_DIR = "packages/omo-codex/plugin"

// The release stamp's own refresh (.github/scripts/release-state-stamp.sh). The stamp proof accepts a lock that moves
// by version only, so a lock this command would change any other way fails the release instead of the PR (#10973).
export const CODEX_PLUGIN_LOCK_REFRESH: readonly string[] = [
  "npm",
  "--prefix",
  PLUGIN_DIR,
  "install",
  "--package-lock-only",
  "--ignore-scripts",
  "--no-audit",
  "--fund=false",
]

type NpmRunner = (argv: readonly string[], cwd: string) => void

type NpmSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => Pick<SpawnSyncReturns<string>, "status" | "stderr" | "error">

type Lockfile = { readonly packages?: Readonly<Record<string, unknown>> } & Readonly<Record<string, unknown>>

export function runNpm([command = "npm", ...args]: readonly string[], cwd: string, spawn: NpmSpawn = spawnSync): void {
  const result = spawn(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" },
    ...npmSpawnOptions(),
  })
  if (result.error) throw new Error(`${[command, ...args].join(" ")} failed to start: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${[command, ...args].join(" ")} failed:\n${result.stderr}`)
}

const differs = (left: unknown, right: unknown) => JSON.stringify(left) !== JSON.stringify(right)

function changedKeys(committed: string, refreshed: string): string[] {
  const before: Lockfile = JSON.parse(committed)
  const after: Lockfile = JSON.parse(refreshed)
  const topLevel = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => key !== "packages" && differs(before[key], after[key]),
  )
  const entries = [...new Set([...Object.keys(before.packages ?? {}), ...Object.keys(after.packages ?? {})])]
    .filter((entry) => differs(before.packages?.[entry], after.packages?.[entry]))
    .map((entry) => `packages[${entry}]`)
  return [...topLevel, ...entries]
}

// The lock entries the refresh rewrites, or null when the committed lock is already what it writes. The committed lock
// is restored either way, so the check never edits the tree it inspects.
export function codexPluginLockDrift(root: string, run: NpmRunner = runNpm): string[] | null {
  const lockPath = join(root, PLUGIN_DIR, "package-lock.json")
  const committed = readFileSync(lockPath, "utf8")
  try {
    run(CODEX_PLUGIN_LOCK_REFRESH, root)
    const refreshed = readFileSync(lockPath, "utf8")
    return refreshed === committed ? null : changedKeys(committed, refreshed)
  } finally {
    writeFileSync(lockPath, committed)
  }
}

if (import.meta.main) {
  const drift = codexPluginLockDrift(fileURLToPath(new URL("../", import.meta.url)))
  if (drift) {
    console.error(
      `::error::${PLUGIN_DIR}/package-lock.json is stale against its linked workspace manifests (${drift.join(", ")}).`,
    )
    console.error(`Run \`${CODEX_PLUGIN_LOCK_REFRESH.join(" ")}\` and commit the lock.`)
    process.exitCode = 1
  }
}

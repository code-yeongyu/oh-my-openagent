import { resolve } from "node:path"

/** Repository root, for guards that scan tracked production source. */
export const ROOT = resolve(import.meta.dir, "..")

const PRODUCTION = [
  /^packages\/[^/]+\/(?:src|bin)\//,
  /^packages\/omo-native\/[^/]+\.ts$/,
  /^packages\/omo-codex\/plugin\/(?:components\/[^/]+\/src|shared\/src|scripts)\//,
  /^bin\//,
  /^postinstall\.mjs$/,
]
const NOT_PRODUCTION =
  /(?:\.(?:test|spec|test-support)\.|\.d\.[cm]?ts$|\.generated\.|\/(?:test|tests|__tests__|testing|fixtures|__fixtures__|test-support)\/)/
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/

/** Tracked hand-written production source files, relative to ROOT: what architecture guards scan. */
export function productionFiles(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "--cached", "-z"], { cwd: ROOT })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`)
  return listed.stdout
    .toString()
    .split("\0")
    .filter((file) => SOURCE.test(file) && !NOT_PRODUCTION.test(file) && PRODUCTION.some((root) => root.test(file)))
}

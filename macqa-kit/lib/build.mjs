// What was built, from which commit. `build.sh` writes the record; every row compares the files with it.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { run } from "./exec.mjs"
import { sha256 } from "./mac.mjs"

const RECORD = "build.json"

function files(dir, root = dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return files(path, root)
    return name === RECORD || name.endsWith(".hung") ? [] : [relative(root, path)]
  })
}

export async function seal(source, bin) {
  const git = async (...args) => (await run("git", ["-C", source, ...args])).out.trim()
  const sha = await git("rev-parse", "HEAD")
  const changes = await git("status", "--porcelain")
  if (!/^[0-9a-f]{40}$/.test(sha) || changes) throw new Error(`${source} is no clean checkout: ${changes.slice(0, 200)}`)
  const binaries = Object.fromEntries(files(bin).sort().map((name) => [name, sha256(join(bin, name))]))
  const record = { sha, source, binaries }
  writeFileSync(join(bin, RECORD), `${JSON.stringify(record, null, 2)}\n`)
  return record
}

export function readBuild(bin) {
  const path = join(bin ?? "", RECORD)
  if (!bin || !existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, "utf8"))
}

/** The first file that is not the one that was built. */
export function replaced(bin, build) {
  return Object.entries(build.binaries).find(([name, sum]) => !existsSync(join(bin, name)) || sha256(join(bin, name)) !== sum)?.[0]
}

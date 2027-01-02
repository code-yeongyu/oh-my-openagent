// One file per attempt, never overwritten, so a row that failed first and passed later still says so.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export function save(out, kind, id, record) {
  const dir = join(out, kind)
  mkdirSync(dir, { recursive: true })
  const attempt = attempts(out, kind, id).length + 1
  const path = join(dir, `${id}.${String(attempt).padStart(3, "0")}.json`)
  writeFileSync(path, `${JSON.stringify({ id, attempt, ...record }, null, 2)}\n`)
  return path
}

export function attempts(out, kind, id) {
  const dir = join(out, kind)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.startsWith(`${id}.`) && name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")))
}

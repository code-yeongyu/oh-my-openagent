import { createHash } from "node:crypto"
import { join } from "node:path"
import { lstat, readFile, readdir } from "@oh-my-opencode/memory-core/fs"

export function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

async function expectedCopies(folder: string, name: string) {
  const match = /^([a-f0-9-]{36})\.(?:moving-|returned-[a-f0-9-]{36}-)?([12])$/.exec(name)
  if (!match) return
  const path = join(folder, match[1] + ".json")
  const stat = await lstat(path)
  if (!stat.isFile()) throw Error("Invalid save record")
  const records: unknown = JSON.parse(await readFile(path, "utf8"))
  if (!Array.isArray(records)) throw Error("Invalid save record")
  const expected = new Map<string, string>()
  for (const entry of records) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") throw Error("Invalid saved path")
    expected.set(entry[0], entry[Number(match[2])])
  }
  return expected
}

export async function retainedSnapshot(folder: string, repo: string) {
  const root = await lstat(folder, { bigint: true })
  if (!root.isDirectory()) throw new Error("Invalid saved folder")
  const hash = createHash("sha256").update(
    JSON.stringify([folder, String(root.dev), String(root.ino), String(root.birthtimeNs)]),
  )
  const changes: string[] = []
  let unverified = false
  async function visit(saved: string, prefix: string, expected?: Map<string, string>) {
    const entries = await readdir(saved, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const copy = join(saved, entry.name)
      const path = prefix + entry.name
      if (entry.isDirectory()) {
        if (saved === folder) await visit(copy, "", await expectedCopies(folder, entry.name))
        else await visit(copy, path + "/", expected)
      } else if (entry.isFile()) {
        if (saved === folder && !entry.name.endsWith(".md")) continue
        const body = await readFile(copy)
        const digest = createHash("sha256").update(body).digest("hex")
        if (expected?.get(path) === digest) continue
        const difference = await compareCurrent(repo, path, copy, body)
        if (!difference) continue
        hash.update(JSON.stringify([copy, digest]))
        if (!expected) unverified = true
        else if (difference === "missing")
          changes.push("The note " + path + " is missing. Its changed copy is at " + copy)
        else if (difference === "fewer")
          changes.push("The saved copy changed. At least one line in " + copy + " appears fewer times in " + path + ".")
        else changes.push("Cannot compare " + path + " with the changed copy at " + copy)
      } else throw new Error("Invalid saved note")
    }
  }
  await visit(folder, "")
  if (changes.length || unverified) return { version: JSON.stringify({ folder, version: hash.digest("hex") }), changes }
}

// The last newline terminates a line. Latin-1 keeps distinct byte sequences distinct even for incomplete UTF-8.
function lines(body: Buffer) {
  const result = body.toString("latin1").split(/\r?\n/)
  if (result.at(-1) === "") result.pop()
  return result
}

function containsEveryLine(current: Buffer, copy: Buffer) {
  const needed = new Map<string, number>()
  for (const line of lines(copy)) needed.set(line, (needed.get(line) ?? 0) + 1)
  for (const line of lines(current)) {
    const count = needed.get(line)
    if (count === 1) needed.delete(line)
    else if (count) needed.set(line, count - 1)
  }
  return needed.size === 0
}

async function compareCurrent(repo: string, path: string, copy: string, body: Buffer) {
  const saved = await lstat(copy, { bigint: true })
  if (!saved.isFile()) throw new Error("Invalid saved note")
  let current = repo
  try {
    for (const part of path.split("/")) {
      current = join(current, part)
      const info = await lstat(current, { bigint: true })
      if (info.isDirectory()) continue
      if (!info.isFile() || current !== join(repo, path)) return "unavailable"
      // A newly created note can still be linked to its saved copy. An in-place edit changes both.
      if (info.ino !== 0n && info.nlink > 1n && info.dev === saved.dev && info.ino === saved.ino) return
      const live = await readFile(current)
      return live.equals(body) || containsEveryLine(live, body) ? undefined : "fewer"
    }
    return "unavailable"
  } catch (error) {
    if (!missing(error)) throw error
    return "missing"
  }
}

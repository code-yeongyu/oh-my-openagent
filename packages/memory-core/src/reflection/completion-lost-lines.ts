import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { touchesSoulPath } from "../soul/paths"
import { findHollowNotes } from "./completion-hollow-notes"

type Git = (
  argv: readonly string[],
  stdin?: string,
) => Promise<{ readonly stdout: string; readonly stdoutBytes?: Buffer }>

async function markdownTree(git: Git, revision: string): Promise<Map<string, string>> {
  const { stdout } = await git(["ls-tree", "-r", "-z", "--full-tree", revision])
  const tree = new Map<string, string>()
  for (const record of stdout.split("\0")) {
    const tab = record.indexOf("\t")
    const [mode, , oid] = record.slice(0, tab).split(" ")
    const path = record.slice(tab + 1)
    if ((mode === "100644" || mode === "100755") && oid && path.endsWith(".md")) tree.set(path, oid)
  }
  return tree
}

function bodyLines(body: string, soul = false): string[] {
  const lines: string[] = []
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || (!soul && /^#{1,6}(?:\s|$)/.test(line))) continue
    const normalized = line
      .replace(/^(?:[-+*]|\d+[.)])\s+/, "")
      .replace(/\[\[[^\]|\n]+(?:\|([^\]\n]*))?\]\]/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
    if (soul || (normalized.length >= 12 && [...normalized].length >= 12)) lines.push(normalized)
  }
  return lines
}

/** Even a short or repeated instruction must remain in its own soul file. */
function lostSoulLines(before: string, after: string): number {
  const remaining = new Map<string, number>()
  for (const line of bodyLines(after, true)) remaining.set(line, (remaining.get(line) ?? 0) + 1)
  let lost = 0
  for (const line of bodyLines(before, true)) {
    const count = remaining.get(line) ?? 0
    if (count === 0) lost++
    else remaining.set(line, count - 1)
  }
  return lost
}

/** Compare committed trees, including unchanged destinations and the old side of renames. */
export async function findLostLines(git: Git, baseSha: string, tipSha: string): Promise<Map<string, string>> {
  const base = await markdownTree(git, baseSha)
  const tip = await markdownTree(git, tipSha)
  const checked = [...base].filter(
    ([path, oid]) =>
      tip.get(path) !== oid &&
      (path.startsWith("system/") || path.startsWith("people/") || (path.startsWith("reference/") && !tip.has(path))),
  )
  const dropped = new Map<string, string>()
  const changed = new Set(
    [...tip.keys()].filter((path) => base.get(path) !== tip.get(path) && !path.startsWith("skills/")),
  )
  if (!checked.length && !changed.size) return dropped

  const ids = new Set([...tip.values(), ...checked.map(([, oid]) => oid)])
  const batch = await git(["cat-file", "--batch"], [...ids].join("\n") + "\n")
  const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  function body(oid: string): string {
    const content = blobs.get(oid)
    if (content === undefined) throw new Error(`Cannot read memory blob ${oid}`)
    return FRONTMATTER_RE.exec(content)?.[2] ?? content
  }

  const landing = new Map([...tip].map(([path, oid]) => [path, body(oid)]))
  const before = checked.map(([path, oid]) => {
    const old = body(oid)
    return { path, old, original: bodyLines(old) }
  })
  const lines = new Map([...landing].map(([path, text]) => [path, bodyLines(text)]))

  // Restoring a destination can remove the only copy of a different note's lines.
  for (;;) {
    const kept = new Set<string>()
    for (const values of lines.values()) for (const line of values) kept.add(line)
    const count = dropped.size
    for (const { path, old, original } of before) {
      if (dropped.has(path)) continue
      const lost = touchesSoulPath([path])
        ? lostSoulLines(old, landing.get(path) ?? "")
        : original.filter((line) => !kept.has(line)).length
      if (lost === 0) continue
      dropped.set(path, `the dream would lose ${lost} line${lost === 1 ? "" : "s"}`)
      changed.delete(path)
      landing.set(path, old)
      lines.set(path, original)
    }
    if (count === dropped.size) break
  }
  for (const path of findHollowNotes(landing, changed)) {
    dropped.set(path, "the note links to no text within five hops")
  }
  return dropped
}

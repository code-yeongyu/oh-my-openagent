import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { touchesSoulPath } from "../soul/paths"
import { bodyLines, protectedLine } from "./completion-note-text"
import { findHollowNotes } from "./completion-hollow-notes"
import { findShrunkNotes } from "./completion-shrink"

const MIN_LOST_REFERENCE_LINES = 10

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

/** Even a short or repeated instruction must remain in its own soul file. */
function lostSoulLines(path: string, before: string, after: string): number {
  const remaining = new Map<string, number>()
  for (const line of bodyLines(path, after, true)) remaining.set(line, (remaining.get(line) ?? 0) + 1)
  let lost = 0
  for (const line of bodyLines(path, before, true)) {
    const count = remaining.get(line) ?? 0
    if (count === 0) lost++
    else remaining.set(line, count - 1)
  }
  return lost
}

function person(path: string): string {
  return path.startsWith("people/") ? (path.slice("people/".length).split("/")[0]?.replace(/\.md$/, "") ?? "") : ""
}

function lineOwners(lines: ReadonlyMap<string, string[]>): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>()
  for (const [path, values] of lines) {
    const owner = person(path)
    for (const line of values) {
      const locations = owners.get(line)
      if (locations) locations.add(owner)
      else owners.set(line, new Set([owner]))
    }
  }
  return owners
}

/** Compare committed trees, including unchanged destinations and the old side of renames. */
export async function findLostLines(
  git: Git,
  baseSha: string,
  tipSha: string,
  originalTipSha = tipSha,
): Promise<Map<string, string>> {
  const base = await markdownTree(git, baseSha)
  const tip = await markdownTree(git, tipSha)
  const checked = [...base].filter(([path, oid]) => tip.get(path) !== oid)
  const dropped = new Map<string, string>()
  const changed = new Set(
    [...tip.keys()].filter((path) => base.get(path) !== tip.get(path) && !path.startsWith("skills/")),
  )
  if (!checked.length && !changed.size) return dropped

  // Earlier validation rounds may already have removed a destination with invalid frontmatter.
  const originalTip = originalTipSha === tipSha ? tip : await markdownTree(git, originalTipSha)
  const ids = new Set([...tip.values(), ...originalTip.values(), ...checked.map(([, oid]) => oid)])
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
    return { path, old, original: bodyLines(path, old) }
  })
  const references = before
    .filter(({ path }) => path.startsWith("reference/") && tip.has(path))
    .map(({ path, original }) => ({ path, before: new Set(original) }))
  const lines = new Map([...landing].map(([path, text]) => [path, bodyLines(path, text)]))
  const held = new Set<string>()
  for (const [path, oid] of originalTip) {
    const values = tip.get(path) === oid ? lines.get(path) : bodyLines(path, body(oid))
    for (const line of values ?? []) held.add(line)
  }

  function restore(path: string, reason: string) {
    dropped.set(path, reason)
    changed.delete(path)
    const oid = base.get(path)
    if (oid) {
      const old = body(oid)
      landing.set(path, old)
      lines.set(path, bodyLines(path, old))
    } else {
      landing.delete(path)
      lines.delete(path)
    }
  }

  // A restore can erase the last copy of text moved from any note, including an edited archive.
  for (;;) {
    const kept = lineOwners(lines)
    const count = dropped.size
    for (const { path, old, original } of before) {
      if (dropped.has(path)) continue
      const owner = person(path)
      const lost = touchesSoulPath([path])
        ? lostSoulLines(path, old, landing.get(path) ?? "")
        : original.filter((line) => {
            const locations = kept.get(line)
            if (locations && (!owner || locations.has(owner) || locations.has(""))) return false
            return held.has(line) || protectedLine(path, line, !tip.has(path))
          }).length
      if (lost) restore(path, `the dream would lose ${lost} line${lost === 1 ? "" : "s"}`)
    }
    if (count !== dropped.size) continue
    // Condensing reference notes is allowed. Count only lines absent from the entire landing tree.
    const edited = references.filter(({ path }) => changed.has(path))
    for (const [path, reason] of findShrunkNotes(edited, kept, MIN_LOST_REFERENCE_LINES)) restore(path, reason)
    if (count !== dropped.size) continue
    for (const path of findHollowNotes(landing, changed)) {
      restore(path, "the note links to no text within five hops")
    }
    if (count === dropped.size) return dropped
  }
}

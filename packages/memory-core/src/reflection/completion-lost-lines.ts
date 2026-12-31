import { isAgreementFile } from "../memfs/agreement-paths"
import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { touchesSoulPath } from "../soul/paths"
import { bodyLines } from "./completion-note-text"
import { findHollowNotes } from "./completion-hollow-notes"
import { findShrunkNotes } from "./completion-shrink"

const MIN_LOST_REFERENCE_LINES = 10

type Git = (
  argv: readonly string[],
  stdin?: string,
) => Promise<{ readonly stdout: string; readonly stdoutBytes?: Buffer }>

export async function markdownTree(git: Git, revision: string): Promise<Map<string, string>> {
  const { stdout } = await git(["ls-tree", "-r", "-z", "--full-tree", revision])
  const tree = new Map<string, string>()
  for (const record of stdout.split("\0")) {
    const tab = record.indexOf("\t")
    const [mode, , oid] = record.slice(0, tab).split(" ")
    const path = record.slice(tab + 1)
    if ((mode === "100644" || mode === "100755") && oid && path.endsWith(".md") && !isAgreementFile(path))
      tree.set(path, oid)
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

interface Source {
  path: string
  removed: string[]
  protected: boolean
  soulLoss: number
}

/** Only lines absent from at least one source can be lost. Index those sources and their
 * surviving copies once. Removing a destination can only endanger its own contributors. */
class LineIndex {
  private readonly sources = new Map<string, Source[]>()
  private readonly owners = new Map<string, Map<string, number>>()

  watch(source: Source) {
    for (const line of new Set(source.removed)) {
      const sources = this.sources.get(line)
      if (sources) sources.push(source)
      else this.sources.set(line, [source])
    }
  }

  has(line: string, owner = "") {
    if (!this.sources.has(line)) return true
    const owners = this.owners.get(line)
    if (!owner) return !!owners?.size
    return owners?.has(owner) || owners?.has("") || false
  }

  update(path: string, lines: string[], delta: 1 | -1, pending?: Set<Source>) {
    const owner = person(path)
    for (const line of lines) {
      const sources = this.sources.get(line)
      if (!sources) continue
      let owners = this.owners.get(line)
      if (!owners) {
        owners = new Map()
        this.owners.set(line, owners)
      }
      const local = (owners.get(owner) ?? 0) + delta
      if (local) owners.set(owner, local)
      else {
        owners.delete(owner)
        if (pending) for (const source of sources) pending.add(source)
      }
    }
  }
}

/** Compare committed trees, including unchanged destinations and the old side of renames. */
export async function findLostLines(
  git: Git,
  baseSha: string,
  tipSha: string,
  alreadyRestored = false,
): Promise<Map<string, string>> {
  const base = await markdownTree(git, baseSha)
  const tip = await markdownTree(git, tipSha)
  const checked = [...base].filter(([path, oid]) => tip.get(path) !== oid)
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
  const lines = new Map([...landing].map(([path, text]) => [path, bodyLines(path, text)]))
  const index = new LineIndex()
  const references = []
  const sources: Source[] = []
  for (const [path, oid] of checked) {
    const old = body(oid)
    const original = bodyLines(path, old)
    const local = new Set(lines.get(path))
    const reference = path.startsWith("reference/")
    if (reference && tip.has(path)) references.push({ path, before: new Set(original) })
    const source = {
      path,
      removed: original.filter((line) => !local.has(line)),
      protected: path.startsWith("system/") || path.startsWith("people/") || (reference && !tip.has(path)),
      soulLoss: touchesSoulPath([path]) ? lostSoulLines(path, old, landing.get(path) ?? "") : 0,
    }
    index.watch(source)
    sources.push(source)
  }
  for (const [path, values] of lines) index.update(path, values, 1)

  let pending = new Set(sources)
  function restore(path: string, reason: string) {
    dropped.set(path, reason)
    changed.delete(path)
    index.update(path, lines.get(path) ?? [], -1, pending)
    const oid = base.get(path)
    if (oid) {
      const old = body(oid)
      landing.set(path, old)
      index.update(path, bodyLines(path, old), 1)
    } else landing.delete(path)
  }

  // Decide each wave against one snapshot. The first refusal widens protection to every
  // source once. Later waves only revisit contributors to a newly restored destination.
  let strict = alreadyRestored
  for (;;) {
    const losses = new Map<string, string>()
    for (const { path, removed, protected: guarded, soulLoss } of pending) {
      if (dropped.has(path) || (!strict && !guarded && !soulLoss)) continue
      const owner = person(path)
      const lost = soulLoss || removed.filter((line) => !index.has(line, owner)).length
      if (lost) losses.set(path, `the dream would lose ${lost} line${lost === 1 ? "" : "s"}`)
    }
    pending.clear()
    if (!losses.size && !strict) {
      for (const [path, reason] of findShrunkNotes(references, index, MIN_LOST_REFERENCE_LINES))
        losses.set(path, reason)
    }
    if (!losses.size) {
      for (const path of findHollowNotes(landing, changed))
        losses.set(path, "the note links to no text within five hops")
    }
    if (!losses.size) return dropped
    for (const [path, reason] of losses) restore(path, reason)
    if (!strict) {
      strict = true
      pending = new Set(sources)
    }
  }
}

import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"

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

function bodyLines(content: string): Set<string> {
  const body = FRONTMATTER_RE.exec(content)?.[2] ?? content
  const lines = new Set<string>()
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (/^#{1,6}(?:\s|$)/.test(line)) continue
    const normalized = line
      .replace(/^(?:[-+*]|\d+[.)])\s+/, "")
      .replace(/\[\[[^\]|\n]+(?:\|([^\]\n]*))?\]\]/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
    if ([...normalized].length >= 12) lines.add(normalized)
  }
  return lines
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
  if (!checked.length) return dropped

  const ids = new Set([...tip.values(), ...checked.map(([, oid]) => oid)])
  const batch = await git(["cat-file", "--batch"], [...ids].join("\n") + "\n")
  const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  const notes = new Map<string, Set<string>>()
  for (const oid of ids) {
    const content = blobs.get(oid)
    if (content === undefined) throw new Error(`Cannot read memory blob ${oid}`)
    notes.set(oid, bodyLines(content))
  }
  // Restoring a destination can remove the only copy of a different note's lines.
  for (;;) {
    const kept = new Set<string>()
    for (const oid of tip.values()) for (const line of notes.get(oid) ?? []) kept.add(line)
    const count = dropped.size
    for (const [path, oid] of checked) {
      if (dropped.has(path)) continue
      const lost = [...(notes.get(oid) ?? [])].filter((line) => !kept.has(line)).length
      if (lost === 0) continue
      dropped.set(path, `the dream would lose ${lost} line${lost === 1 ? "" : "s"}`)
      tip.set(path, oid)
    }
    if (count === dropped.size) return dropped
  }
}

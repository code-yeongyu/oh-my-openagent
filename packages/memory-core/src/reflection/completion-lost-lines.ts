import { isAgreementFile } from "../memfs/agreement-paths"
import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { noteLines } from "./completion-note-text"
import { lineBalance } from "./line-movements"
import { noteChanges } from "./link-removals"

type Git = Parameters<typeof noteChanges>[0]

interface Note {
  readonly lines: readonly string[]
  /** The notes its links lead to. */
  readonly links: ReadonlySet<string>
}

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

/**
 * The notes a dream has to leave as they were, with the reason. No line may stand less often in all notes together
 * than before the dream: when a count falls, the old notes that hold the line less often go back, and that is repeated
 * until nothing falls. Lines are compared as written (`noteLines`), in every note, whatever folder it is in. A line of
 * a person's notes has to stay in that person's notes or in a note of nobody, and a line of a soul file (`soulPaths`,
 * from the caller: the SDK bundles this module) in that file. After a dream puts notes back, a new note that repeats no
 * old line goes too, unless a note that stays links to it. A reflection can still add independent notes.
 */
export async function findLostLines(
  git: Git,
  baseSha: string,
  tipSha: string,
  soulPaths: readonly string[],
  alreadyRestored = false,
  moves?: ReadonlyMap<string, string>,
  kind: "dream" | "reflection" = "dream",
): Promise<Map<string, string>> {
  const base = await markdownTree(git, baseSha)
  const tip = await markdownTree(git, tipSha)
  const changed = [...base].filter(([path, oid]) => tip.get(path) !== oid)
  const dropped = new Map<string, string>()
  if (!alreadyRestored && changed.length === 0) return dropped

  const moved = moves ?? (await noteChanges(git, baseSha, tipSha, undefined, true)).moved
  const known = (path: string): boolean => base.has(path) || tip.has(path)
  const ids = new Set([...tip.values(), ...changed.map(([, oid]) => oid)])
  const batch = await git(["cat-file", "--batch"], [...ids].join("\n") + "\n")
  const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  function read(from: string, oid: string): Note {
    const content = blobs.get(oid)
    if (content === undefined) throw new Error(`Cannot read memory blob ${oid}`)
    const links = new Set<string>()
    const lines = noteLines(from, FRONTMATTER_RE.exec(content)?.[2] ?? content, (target, wiki) => {
      const note = wiki && !known(target) && known(`${target}.md`) ? `${target}.md` : target
      const to = moved.get(note) ?? note
      links.add(to)
      return to
    })
    return { lines, links }
  }

  // Link repair has already rebased relative links at the destination.
  const after = new Map([...tip].map(([path, oid]) => [path, read(path, oid)]))
  const before = new Map(changed.map(([path, oid]) => [path, read(path, oid)]))
  const balance = lineBalance()
  for (const [path, note] of before) balance.record(path, note.lines, after.get(path)?.lines ?? [])
  for (const [path, note] of after) if (!base.has(path)) balance.record(path, [], note.lines)

  function putBack(path: string, reason: string): void {
    dropped.set(path, reason)
    balance.restore(path)
    const old = before.get(path)
    if (old === undefined) after.delete(path)
    else after.set(path, old)
  }

  // A rule or a bare fence stands in many notes: only a line with a letter or a digit ties a new note to old text.
  function newNotesWithoutOldLines(): string[] {
    const old = new Set<string>()
    for (const path of base.keys()) {
      for (const line of (before.get(path) ?? after.get(path))?.lines ?? [])
        if (/[\p{L}\p{N}]/u.test(line)) old.add(line)
    }
    const stays = new Set(
      [...after.keys()].filter((path) => base.has(path) || after.get(path)?.lines.some((line) => old.has(line))),
    )
    // A set also visits what is added while it is walked: links are followed from note to note, and new notes that
    // only link to each other do not keep each other.
    for (const path of stays) for (const to of after.get(path)?.links ?? []) if (after.has(to)) stays.add(to)
    return [...after.keys()].filter((path) => !stays.has(path))
  }

  // Soul files have to return regardless of other copies; count those copies before restoring another note.
  const ordered = [...before.keys()].sort((a, b) => Number(soulPaths.includes(b)) - Number(soulPaths.includes(a)))
  for (;;) {
    const previous = dropped.size
    for (const path of ordered) {
      if (dropped.has(path)) continue
      const lost = balance.losses(path, soulPaths.includes(path))
      if (lost) putBack(path, `the ${kind} would lose ${lost} line${lost === 1 ? "" : "s"}`)
    }
    if (kind === "dream" && previous === dropped.size && (alreadyRestored || dropped.size > 0)) {
      for (const path of newNotesWithoutOldLines())
        putBack(path, "the dream put notes back, and this new note repeats no line of an old one")
    }
    if (previous === dropped.size) return dropped
  }
}

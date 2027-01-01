import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { noteLines } from "./completion-note-text"

type Git = (
  argv: readonly string[],
  stdin?: string,
) => Promise<{ readonly stdout: string; readonly stdoutBytes?: Buffer }>

interface Note {
  readonly lines: readonly string[]
  /** The notes its links lead to. */
  readonly links: ReadonlySet<string>
}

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

/** Old path -> new path of every note the run moved or renamed, as git sees it. */
async function movedNotes(git: Git, baseSha: string, tipSha: string): Promise<Map<string, string>> {
  const parts = (await git(["diff", "--name-status", "-M", "-z", `${baseSha}..${tipSha}`, "--"])).stdout.split("\0")
  const moved = new Map<string, string>()
  for (let index = 0; index + 1 < parts.length; index += 2) {
    if (!/^[RC]/.test(parts[index] ?? "")) continue
    if (parts[index]?.startsWith("R")) moved.set(parts[index + 1] ?? "", parts[index + 2] ?? "")
    index += 1
  }
  return moved
}

/** Whose note a path is. A line of a person's notes counts only there and in notes of nobody. */
function person(path: string): string {
  return path.startsWith("people/") ? (path.slice("people/".length).split("/")[0]?.replace(/\.md$/, "") ?? "") : ""
}

/** How often each line stands in the notes, by the person whose notes hold it ("" for notes of nobody). */
class Copies {
  private readonly byLine = new Map<string, Map<string, number>>()

  add(path: string, lines: readonly string[], delta: 1 | -1): void {
    const owner = person(path)
    for (const line of lines) {
      const owners = this.byLine.get(line) ?? new Map<string, number>()
      this.byLine.set(line, owners)
      owners.set(owner, (owners.get(owner) ?? 0) + delta)
    }
  }

  /** The copies a note of `owner` can count on: all of them, or for a person's note that person's and nobody's. */
  count(line: string, owner: string): number {
    const owners = this.byLine.get(line)
    if (owners === undefined) return 0
    if (owner) return (owners.get(owner) ?? 0) + (owners.get("") ?? 0)
    let all = 0
    for (const copies of owners.values()) all += copies
    return all
  }
}

function tally(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1)
  return counts
}

/**
 * The notes a dream has to leave as they were, with the reason. No line may stand less often in all notes together
 * than before the dream: when a count falls, the old notes that hold the line less often go back, and that is repeated
 * until nothing falls. Lines are compared as written (`noteLines`), in every note, whatever folder it is in. A line of
 * a person's notes has to stay in that person's notes or in a note of nobody, and a line of a soul file (`soulPaths`,
 * from the caller: the SDK bundles this module) in that file. Once a note went back, a new note that repeats no old
 * line goes too, unless a note that stays links to it: what it says about the dream no longer holds.
 */
export async function findLostLines(
  git: Git,
  baseSha: string,
  tipSha: string,
  soulPaths: readonly string[],
): Promise<Map<string, string>> {
  const base = await markdownTree(git, baseSha)
  const tip = await markdownTree(git, tipSha)
  const changed = [...base].filter(([path, oid]) => tip.get(path) !== oid)
  const dropped = new Map<string, string>()
  if (changed.length === 0) return dropped

  const moved = await movedNotes(git, baseSha, tipSha)
  const movedFrom = new Map([...moved].map(([from, to]) => [to, from]))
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

  // A moved note's relative links are read from where they were written, as the link repair reads them.
  const after = new Map([...tip].map(([path, oid]) => [path, read(movedFrom.get(path) ?? path, oid)]))
  const before = new Map(changed.map(([path, oid]) => [path, read(path, oid)]))
  const [was, now] = [new Copies(), new Copies()]
  for (const path of base.keys()) was.add(path, (before.get(path) ?? after.get(path))?.lines ?? [], 1)
  for (const [path, note] of after) now.add(path, note.lines, 1)

  function putBack(path: string, reason: string): void {
    dropped.set(path, reason)
    now.add(path, after.get(path)?.lines ?? [], -1)
    const old = before.get(path)
    if (old === undefined) after.delete(path)
    else {
      after.set(path, old)
      now.add(path, old.lines, 1)
    }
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
  const ordered = [...before].sort(([a], [b]) => Number(soulPaths.includes(b)) - Number(soulPaths.includes(a)))
  for (;;) {
    const losses = new Map<string, string>()
    for (const [path, old] of ordered) {
      if (dropped.has(path)) continue
      const [owner, soul, held] = [person(path), soulPaths.includes(path), tally(after.get(path)?.lines ?? [])]
      let lost = 0
      for (const [line, copies] of tally(old.lines)) {
        if ((held.get(line) ?? 0) >= copies) continue
        if (soul || now.count(line, owner) < was.count(line, owner) || now.count(line, "") < was.count(line, ""))
          lost += 1
      }
      if (lost > 0) {
        const reason = `the dream would lose ${lost} line${lost === 1 ? "" : "s"}`
        losses.set(path, reason)
        putBack(path, reason)
      }
    }
    if (losses.size === 0 && dropped.size > 0) {
      for (const path of newNotesWithoutOldLines())
        losses.set(path, "the dream put notes back, and this new note repeats no line of an old one")
    }
    if (losses.size === 0) return dropped
    for (const [path, reason] of losses) if (!dropped.has(path)) putBack(path, reason)
  }
}

import { posix } from "node:path"
import { parseCatFileBatch } from "../git/repo-tree"
import { lineMovements } from "./line-movements"
import type { Run } from "./completion-repair"
import { ARCHIVE_PATH, type Successor } from "./link-rewrite"

export interface TreeEntry {
  readonly path: string
  readonly regular: boolean
  readonly blob?: string
}

export interface Removals {
  readonly removed: ReadonlyMap<string, Successor>
  /** rename destination -> its source, so a moved note's own relative links are resolved from where they were written */
  readonly movedFrom: ReadonlyMap<string, string>
}

export async function listTree(run: Run, revision: string): Promise<TreeEntry[]> {
  const out = await must(run, ["ls-tree", "-r", "-z", "--full-tree", revision])
  return out
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t")
      const [mode = "", type, id] = line.slice(0, tab).split(" ")
      return {
        path: line.slice(tab + 1),
        blob: type === "blob" ? id : undefined,
        regular: mode === "100644" || mode === "100755",
      }
    })
}

type Git = (argv: readonly string[], stdin?: string) => Promise<{ stdout: string; stdoutBytes?: Buffer }>

/** Git can pair two unrelated monthly notes or miss a short move entirely. Use the same
 * occurrence test for all added and deleted notes, even when Git calls them a rename. */
export async function noteChanges(
  git: Git,
  base: string,
  tip: string,
  known?: ReadonlyMap<string, string>,
  rebased = false,
) {
  const { stdout } = await git(["diff", "--raw", "--no-abbrev", "-M", "-z", base, tip, "--"])
  const parts = stdout.split("\0")
  const removed = new Set<string>()
  const before = new Map<string, string>()
  const after = new Map<string, string>()
  const moved = new Map<string, string>()
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const [left, right, old, next, status = ""] = (parts[index] ?? "").slice(1).split(" ")
    const from = parts[index + 1] ?? ""
    const pair = /^[RC]/.test(status)
    const to = pair ? (parts[index + 2] ?? "") : from
    if (pair) index++
    if (status.startsWith("R") && !from.endsWith(".md") && old === next) {
      moved.set(from, to)
      continue
    }
    if (status === "D" || status.startsWith("R")) {
      removed.add(from)
      if (old && left?.startsWith("100") && from.endsWith(".md")) before.set(from, old)
    }
    if (/^[ARC]/.test(status) && next && right?.startsWith("100") && to.endsWith(".md")) after.set(to, next)
  }
  if (before.size && after.size) {
    if (!known) {
      const ids = new Set([...before.values(), ...after.values()])
      const batch = await git(["cat-file", "--batch"], [...ids].join("\n") + "\n")
      const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
      for (const side of [before, after]) {
        for (const [path, id] of side) {
          const text = blobs.get(id)
          if (text === undefined) throw new Error("Missing note in move comparison")
          side.set(path, text)
        }
      }
      known = lineMovements(before, after, rebased).moved
    }
    for (const [from, to] of known) if (before.has(from) && after.has(to)) moved.set(from, to)
  }
  return { deleted: [...removed].filter((path) => !moved.has(path)), moved }
}

export type NoteChanges = Awaited<ReturnType<typeof noteChanges>>

/** Every path `base..tip` removed, with where its links go: the rename destination, the archive, or nowhere. */
export async function removedPaths(
  run: Run,
  baseSha: string,
  tipSha: string,
  live: ReadonlySet<string>,
  changes?: NoteChanges,
): Promise<Removals> {
  const { deleted, moved } =
    changes ??
    (await noteChanges(
      async (argv, stdin) => {
        const result = await run(argv, undefined, stdin)
        if (result.code !== 0) throw new Error(result.stderr.trim() || "Cannot read removed notes")
        return result
      },
      baseSha,
      tipSha,
    ))
  const removed = new Map<string, Successor>()
  const movedFrom = new Map<string, string>()
  for (const [from, to] of moved) {
    if (live.has(from)) continue
    removed.set(from, { kind: "moved", path: to })
    movedFrom.set(to, from)
  }
  const archived = live.has(ARCHIVE_PATH) ? await archiveAdditions(run, baseSha, tipSha) : ""
  const names = new Map<string, number>()
  for (const path of [...live, ...deleted]) names.set(posix.basename(path), (names.get(posix.basename(path)) ?? 0) + 1)
  for (const path of deleted) {
    const unique = names.get(posix.basename(path)) === 1
    removed.set(path, recordedIn(archived, path, unique) ? { kind: "archived" } : { kind: "removed" })
  }
  return { removed, movedFrom }
}

async function archiveAdditions(run: Run, baseSha: string, tipSha: string): Promise<string> {
  const out = await must(run, ["diff", "-U0", "--no-color", baseSha, tipSha, "--", ARCHIVE_PATH])
  return out
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n")
}

/**
 * Whether the lines this run added to `ARCHIVE.md` name `path`: its repository path (with or without `.md`), or its
 * bare file name with `.md` when no other note shares that name. The name must end there, so `x.mdx` or `x.txt`
 * never counts as naming `x.md`.
 */
function recordedIn(archived: string, path: string, uniqueName: boolean): boolean {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const end = "(?![\\w/-]|\\.\\w)"
  const start = "(^|[^\\w./-])"
  const stem = escape(path.replace(/\.md$/, ""))
  if (new RegExp(`${start}${stem}(\\.md)?${end}`).test(archived)) return true
  return (
    uniqueName && path.endsWith(".md") && new RegExp(`${start}${escape(posix.basename(path))}${end}`).test(archived)
  )
}

export async function must(run: Run, argv: readonly string[]): Promise<string> {
  const result = await run(argv)
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv.join(" ")} failed`)
  return result.stdout
}

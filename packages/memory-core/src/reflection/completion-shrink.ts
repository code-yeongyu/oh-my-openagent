import { isAgreementFile } from "../memfs/agreement-paths"
/** A run loses most of a note when it drops at least this many of its lines and more than half of them. */
const MIN_LOST_LINES = 50
/** Regular files and symlinks. A submodule link names a commit, so it has no text to compare. */
const BLOB_MODE = /^1[02]0/

type Git = (argv: readonly string[]) => Promise<{ readonly stdout: string }>

interface ChangedNote {
  readonly path: string
  readonly before: ReadonlySet<string>
  readonly after: ReadonlySet<string>
}

/**
 * Notes a run cut to less than half while losing most of their lines, with the reason (#16207): a model that means to
 * add one line can write the whole file with only that line. Lines are compared as exact, distinct text. A line that
 * another changed note holds is not lost, so merging repeated lines and moving lines pass; condensing a long note into
 * a short summary does not. A note listed here goes back to its old text and leaves the change, so it keeps no lines
 * for the others: the next screening, which no longer sees it, then agrees with this one. A deleted note is an explicit
 * act and passes. `git` throws when a command fails: an old text that cannot be read never counts as "no note".
 */
export async function findShrunkReflectionNotes(
  git: Git,
  baseSha: string,
  tipSha: string,
): Promise<Map<string, string>> {
  const raw = await git(["diff", "--raw", "--no-renames", "-z", `${baseSha}..${tipSha}`, "--"])
  const fields = raw.stdout.split("\0")
  const linesAt = async (mode: string, revision: string, path: string): Promise<Set<string>> => {
    if (!BLOB_MODE.test(mode)) return new Set()
    const { stdout } = await git(["cat-file", "blob", `${revision}:${path}`])
    return new Set(stdout.split(/\r?\n/).filter((line) => line.trim()))
  }
  const notes: ChangedNote[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [entry = "", path = ""] = fields.slice(index, index + 2)
    const [oldMode = "", newMode = ""] = entry.slice(1).split(" ")
    if (isAgreementFile(path) || !BLOB_MODE.test(newMode) || !path.endsWith(".md")) continue
    const before = await linesAt(oldMode, baseSha, path)
    notes.push({ path, before, after: await linesAt(newMode, tipSha, path) })
  }
  const shrunk = new Map<string, string>()
  for (;;) {
    const landing = notes.filter((note) => !shrunk.has(note.path))
    const kept = new Set(landing.flatMap((note) => [...note.after]))
    const shortened = landing.filter(({ before, after }) => after.size < before.size / 2)
    const losses = findShrunkNotes(shortened, kept, MIN_LOST_LINES)
    if (!losses.size) return shrunk
    for (const [path, reason] of losses) shrunk.set(path, reason)
  }
}

/** Each caller supplies the notes it protects and all the places their lines can survive. */
export function findShrunkNotes(
  notes: readonly Pick<ChangedNote, "path" | "before">[],
  kept: Pick<ReadonlySet<string>, "has">,
  minimumLostLines: number,
): Map<string, string> {
  const shrunk = new Map<string, string>()
  for (const { path, before } of notes) {
    if (before.size < minimumLostLines) continue
    const lost = [...before].filter((line) => !kept.has(line)).length
    if (lost < minimumLostLines || lost <= before.size / 2) continue
    shrunk.set(path, `the change would lose ${lost} of ${before.size} lines; edit the note instead of rewriting it`)
  }
  return shrunk
}

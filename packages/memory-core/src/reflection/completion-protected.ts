import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"

type Git = (
  argv: readonly string[],
  stdin?: string,
) => Promise<{ readonly stdout: string; readonly stdoutBytes?: Buffer }>

const FACTS_DIR = "notes/facts/"
/** Regular files and symlinks. Anything else, or an absent side, has no text. */
const BLOB_MODE = /^1[02]0/

/**
 * Existing notes a run may not change the way it did, with the reason (#16207). The child's own guard refuses these
 * changes first; this holds for every other way they can reach the branch. `git` throws when a command fails.
 */
export async function findProtectedNotes(
  git: Git,
  baseSha: string,
  tipSha: string,
  kind: "reflection" | "dream",
): Promise<Map<string, string>> {
  const { stdout } = await git(["diff", "--raw", "--no-abbrev", "--no-renames", "-z", `${baseSha}..${tipSha}`, "--"])
  const fields = stdout.split("\0")
  const changes: { path: string; oldId?: string; newId?: string }[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [entry = "", path = ""] = fields.slice(index, index + 2)
    const [oldMode = "", newMode = "", oldId = "", newId = ""] = entry.slice(1).split(" ")
    if (kind !== "dream" && path.startsWith(FACTS_DIR)) changes.push({ path })
    else if (BLOB_MODE.test(oldMode) && path.endsWith(".md")) {
      changes.push({ path, oldId, ...(BLOB_MODE.test(newMode) ? { newId } : {}) })
    }
  }
  // All texts in one git process: one per note costs a person on Windows seconds when a run changes many notes.
  const ids = new Set(changes.flatMap(({ oldId, newId }) => [oldId, newId]).filter((id) => id !== undefined))
  const batch = ids.size > 0 ? await git(["cat-file", "--batch"], `${[...ids].join("\n")}\n`) : undefined
  const blobs = batch ? parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout)) : new Map<string, string>()
  const read = (id: string): string => {
    const content = blobs.get(id)
    if (content === undefined) throw new Error(`Cannot read memory blob ${id}`)
    return content
  }
  const found = new Map<string, string>()
  for (const { path, oldId, newId } of changes) {
    if (oldId === undefined) {
      found.set(path, `only the facts writer and dreams change ${FACTS_DIR}`)
      continue
    }
    const before = read(oldId)
    if (isReadOnlyNote(before)) found.set(path, "the note is marked read_only: true")
    else if (before !== "" && newId !== undefined && read(newId) === "")
      found.set(path, "the change would leave the note empty; a note is deleted, not emptied")
  }
  return found
}

export function isReadOnlyNote(content: string): boolean {
  const header = FRONTMATTER_RE.exec(content.replace(/\r\n?/g, "\n"))?.[1] ?? ""
  return /^read_only:[ \t]*["']?true["']?[ \t]*$/m.test(header)
}

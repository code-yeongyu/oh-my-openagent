import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"

type Git = (argv: readonly string[]) => Promise<{ readonly stdout: string }>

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
  bodies?: { before: ReadonlyMap<string, string>; after: ReadonlyMap<string, string> },
): Promise<Map<string, string>> {
  const { stdout } = await git(["diff", "--raw", "--no-abbrev", "--no-renames", "-z", `${baseSha}..${tipSha}`, "--"])
  const fields = stdout.split("\0")
  const found = new Map<string, string>()
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [entry = "", path = ""] = fields.slice(index, index + 2)
    const [oldMode = "", newMode = "", oldId = "", newId = ""] = entry.slice(1).split(" ")
    if (kind !== "dream" && path.startsWith(FACTS_DIR)) {
      found.set(path, `only the facts writer and dreams change ${FACTS_DIR}`)
      continue
    }
    if (!BLOB_MODE.test(oldMode) || !path.endsWith(".md")) continue
    const before = bodies ? (bodies.before.get(path) ?? "") : (await git(["cat-file", "blob", oldId])).stdout
    if (isReadOnlyNote(before)) found.set(path, "the note is marked read_only: true")
    else if (
      before !== "" &&
      BLOB_MODE.test(newMode) &&
      (bodies ? bodies.after.get(path) === "" : (await git(["cat-file", "-s", newId])).stdout.trim() === "0")
    )
      found.set(path, "the change would leave the note empty; a note is deleted, not emptied")
  }
  return found
}

export function isReadOnlyNote(content: string): boolean {
  const header = FRONTMATTER_RE.exec(content.replace(/\r\n?/g, "\n"))?.[1] ?? ""
  return /^read_only:[ \t]*["']?true["']?[ \t]*$/m.test(header)
}

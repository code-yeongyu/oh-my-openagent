import { onTestFinished } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../../test-support/remove-tree"

// Git for Windows validates fast-import paths even without a checkout. Build the two
// commits from tree objects so the test names never need to be Windows filenames.
export function repoWithChange(
  changedPath: string,
  content = "export const value = 1\n",
  decoy?: string,
): { readonly dir: string; readonly head: string } {
  const dir = mkdtempSync(join(tmpdir(), "omo-ci-change-"))
  onTestFinished(() => removeTreeSync(dir))
  const git = (args: string[], input = "") =>
    execFileSync("git", args, { cwd: dir, windowsHide: true, encoding: "utf8", input }).trim()
  git(["init", "-q", "-b", "dev"])
  const tree = (entries: string) => git(["mktree", "-z"], entries)
  function entry(path: string, body: string): string {
    const slash = path.indexOf("/")
    if (slash === -1) return `100644 blob ${git(["hash-object", "-w", "--stdin"], body)}\t${path}\0`
    const subtree = tree(entry(path.slice(slash + 1), body))
    return `040000 tree ${subtree}\t${path.slice(0, slash)}\0`
  }
  const commit = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree"]
  const base = git([...commit, tree(""), "-m", "base"])
  const entries = entry(changedPath, content) + (decoy ? entry(decoy, "export const value = 2\n") : "")
  const head = git([...commit, tree(entries), "-p", base, "-m", "change"])
  git(["update-ref", "HEAD", head])
  return { dir, head }
}

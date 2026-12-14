import { onTestFinished } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../../test-support/remove-tree"

// Build committed trees without checking out names containing ':' or '*' on Windows.
export function repoWithChange(
  changedPath: string,
  content = "export const value = 1\n",
  decoy?: string,
): { readonly dir: string; readonly head: string } {
  const dir = mkdtempSync(join(tmpdir(), "omo-ci-change-"))
  onTestFinished(() => removeTreeSync(dir))
  const options = { cwd: dir, windowsHide: true }
  execFileSync("git", ["init", "-q", "-b", "dev"], options)
  const commit = "commit refs/heads/dev\ncommitter t <t@example.invalid> 1700000000 +0000\n"
  const file = (path: string, body: string) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(body)}\n${body}\n`
  const input =
    `${commit}data 4\nbase\n\n${commit}data 6\nchange\n` +
    file(changedPath, content) +
    (decoy ? file(decoy, "export const value = 2\n") : "") +
    "\n"
  execFileSync("git", ["fast-import", "--quiet"], { ...options, input })
  const head = execFileSync("git", ["rev-parse", "HEAD"], { ...options, encoding: "utf8" }).trim()
  return { dir, head }
}

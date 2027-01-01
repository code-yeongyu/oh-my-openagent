import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

import { CHILD_CONFINEMENT_LOADED_FILENAME } from "../child-write-confinement"

const git = promisify(execFile)
const repo = process.env.MEMORY_DIR
if (!repo) throw new Error("MEMORY_DIR missing")
// A real child's guard leaves this once it is in force.
await writeFile(join(dirname(process.env.COMMIT_MESSAGE_PATH ?? ""), CHILD_CONFINEMENT_LOADED_FILENAME), "")
const path = process.env.AUDIT_PATH
if (path) {
  const audit = JSON.parse(await readFile(path, "utf8"))
  if (audit.counts.link_dangling !== 1 || audit.counts.content_duplicate !== 1 || audit.counts.path_orphan !== 1) {
    throw new Error("three-defect audit input missing")
  }
  // The dangling line and both copies stay as written: the destination goes on a new line, the copies in the report.
  const source = join(repo, "reference/a.md")
  await writeFile(source, `${await readFile(source, "utf8")}[[reference/moved-here.md]]\n`)
  await mkdir(join(repo, "reference"), { recursive: true })
  await git("git", ["mv", "scratch/stray.md", "reference/stray.md"], { cwd: repo })
  await git("git", ["add", "reference"], { cwd: repo })
  await git("git", ["commit", "-m", "fix(dream): repair corpus structure"], { cwd: repo })
  console.log("fixed path_orphan 1 / left link_dangling 1, content_duplicate 1 (reference/dup1.md, reference/dup2.md)")
} else {
  console.log("No audit input; structural repairs unavailable")
}

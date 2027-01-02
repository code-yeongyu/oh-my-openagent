import { join } from "node:path"
import {
  createLockRecord,
  createNodeGitExec,
  GitMemoryRepo,
  noticeLockPath,
  withLock,
} from "@oh-my-opencode/memory-core"
import { mkdir } from "@oh-my-opencode/memory-core/fs"
import type { MemoryIdentityContext } from "./context"
import { readRunTextTail, writeRunTextAtomic } from "./worker/run-artifacts"

export async function checkMemoryLoss(context: MemoryIdentityContext, notify: (message: string) => void) {
  const { repo: cwd, notices, locks } = context.identityPaths
  const repo = new GitMemoryRepo({ dir: cwd, agentId: context.identity })
  const cursor = join(notices, "size-head")
  const read = () => readRunTextTail(cursor, 64)
  const current = await repo.head()
  if (!current || current === (await read())) return
  await withLock(noticeLockPath(locks), await createLockRecord("memory size"), async () => {
    const from = await read()
    const head = await repo.head()
    if (!head || from === head) return
    await mkdir(notices, { recursive: true, mode: 0o700 })
    if (/^[0-9a-f]{40,64}$/.test(from)) {
      for (const [sha, bytes] of await losses(cwd, from, head)) {
        const id = sha.slice(0, 12)
        notify(
          `Memory notes shrank by ${bytes} bytes in ${id}. In ${cwd}, inspect with git diff --stat ${id}^ ${id}. Save local edits first, then restore a note with git restore --source=${id}^ -- path/to/note.md.`,
        )
        if (sha !== head) await writeRunTextAtomic(cursor, sha)
      }
    }
    await writeRunTextAtomic(cursor, head)
  })
}

async function losses(cwd: string, from: string, head: string) {
  const exec = createNodeGitExec()
  const git = async (args: string[], stdin?: string) => {
    const result = await exec.run(args, { cwd, stdin, timeoutMs: 5000 })
    if (result.code !== 0) throw new Error(result.stderr)
    return result.stdout
  }
  // Compare each published tree to its first parent. Exact renames have no loss.
  const history = ["log", "--first-parent", "--diff-merges=first-parent", "--reverse", "--format=%x00%H"]
  const stable = ["--no-show-signature", "--no-follow", "--no-color", "--ignore-missing"]
  const raw = ["--raw", "--no-abbrev", "-M100%", "--diff-filter=DMT"]
  const log = await git([...history, ...stable, ...raw, `${from}..${head}`, "--", ":(icase)*.md"])
  const changes = log
    .split("\0")
    .slice(1)
    .map((record) => {
      const [sha, ...lines] = record.trim().split("\n")
      const pairs = lines.filter((line) => line.startsWith(":")).map((line) => line.split(" ", 4).slice(2))
      return { sha, pairs }
    })
  const ids = new Set(changes.flatMap(({ pairs }) => pairs.flat()))
  const blobs = [...ids].filter((id) => !/^0+$/.test(id))
  const alarms = new Map<string, number>()
  if (!blobs.length) return alarms
  const sizes = await git(["cat-file", "--batch-check=%(objectsize)"], blobs.join("\n") + "\n")
  const bytes = sizes.trim().split("\n").map(Number)
  if (bytes.length !== blobs.length || bytes.some(isNaN)) throw new Error("Missing note sizes")
  const size = new Map(blobs.map((oid, i) => [oid, bytes[i]]))
  for (const { sha, pairs } of changes) {
    let total = 0
    let large = false
    for (const [old, next] of pairs) {
      const before = size.get(old) ?? 0
      const after = size.get(next) ?? 0
      total += Math.max(0, before - after)
      if (before > 4096 && 2 * after < before) large = true
    }
    if (large || total > 20480) alarms.set(sha, total)
  }
  return alarms
}

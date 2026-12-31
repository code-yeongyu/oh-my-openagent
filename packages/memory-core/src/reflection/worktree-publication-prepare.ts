import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { chmod, mkdir, rm, writeFile } from "../fs/resilient"
import { gitOrThrow } from "./worktree-integration-git"
import {
  hashBytes,
  inspect,
  type Change,
  type PreparedChange,
  type PublicationTarget,
  type Version,
} from "./worktree-publication-files"

export async function checkout(tree: PublicationTarget, path: string, oid: string) {
  const result = await gitOrThrow(tree.exec, tree.parent.dir, ["cat-file", "--filters", "--path=" + path, oid])
  return result.stdoutBytes ?? Buffer.from(result.stdout)
}

// Count occurrences. When one version already contains the other, avoid a second replacement.
export function union(old: Buffer, next: Buffer) {
  const counts = new Map<string, number>()
  const lines = (b: Buffer) => b.toString().match(/[^\n]*\n|[^\n]+$/g) ?? []
  for (const line of lines(old)) counts.set(line, (counts.get(line) ?? 0) + 1)
  const extra = lines(next).filter((line) => {
    const count = counts.get(line) ?? 0
    if (count) counts.set(line, count - 1)
    return !count
  })
  if (![...counts.values()].some(Boolean)) return next
  if (!extra.length) return old
  return Buffer.concat([old, Buffer.from((old.at(-1) === 10 ? "" : "\n") + extra.join(""))])
}

export async function withPreparedFiles<T>(
  tree: PublicationTarget,
  changes: Change[],
  run: (plan: PreparedChange[]) => Promise<T>,
) {
  const dir = tree.parent.dir
  const scratch = join(dirname(tree.commonConfigPath), "omo-checkout-" + randomUUID())
  const prepared: PreparedChange[] = []
  await mkdir(scratch)
  try {
    tree.afterPublicationWrite?.()
    for (const change of changes) {
      const { path, before, after, mode } = change
      const source = before ? path : changes.find((item) => !item.after && item.before === after)?.path
      const original = source ? await inspect(dir, source) : undefined
      const save = async (data: Buffer, oid: string): Promise<Version> => {
        const file = join(scratch, randomUUID())
        await writeFile(file, data, { flag: "wx", mode: 0o600 })
        tree.afterPublicationWrite?.()
        await chmod(file, original ? original.mode & 0o777 : mode & 0o700)
        tree.afterPublicationWrite?.()
        return { hash: hashBytes(data), file, oid }
      }
      const prior = before ? await checkout(tree, path, before) : undefined
      const data = after ? await checkout(tree, path, after) : undefined
      const old: Version = prior ? { hash: hashBytes(prior), oid: before } : {}
      const next: Version = data && after ? await save(data, after) : {}
      let both = prior ? old : next
      if (prior && data) {
        const bytes = union(prior, data)
        if (bytes === data) both = next
        else if (bytes !== prior) {
          const blob = await tree.exec.run(["hash-object", "-w", "--path=" + path, "--stdin"], {
            cwd: dir,
            timeoutMs: 30000,
            stdin: bytes,
          })
          if (blob.code !== 0) throw new Error(blob.stderr)
          tree.afterPublicationWrite?.()
          both = await save(bytes, blob.stdout.trim())
        }
      }
      prepared.push({ ...change, old, both, next })
    }
    return await run(prepared)
  } finally {
    await rm(scratch, { force: true, recursive: true })
    tree.afterPublicationWrite?.()
  }
}

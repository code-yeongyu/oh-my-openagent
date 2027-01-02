import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { chmod, mkdir, readdir, rm, writeFile } from "../fs/resilient"
import { parseCatFileBytes } from "../git/repo-tree"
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

// A checkout with filters may have a different byte count than the blob header
// in cat-file --batch. Only batch files that Git would return unchanged.
async function plainBlobs(tree: PublicationTarget, plan: Change[]) {
  if (plan.length < 4) return
  const options = { cwd: tree.parent.dir, timeoutMs: 30000 }
  const config = await tree.exec.run(["config", "--get", "core.autocrlf"], options)
  if (config.code !== 1 && (config.code !== 0 || config.stdout.trim() !== "false")) return
  const attrs = await tree.exec.run(["check-attr", "-z", "--stdin", "--all"], {
    ...options,
    stdin: plan.map((change) => change.path + "\0").join(""),
  })
  if (attrs.code || attrs.stdout) return
  const ids = new Set(plan.flatMap((change) => [change.before, change.after]).filter(Boolean))
  const result = await tree.exec.run(["cat-file", "--batch"], { ...options, stdin: [...ids].join("\n") + "\n" })
  if (!result.code && result.stdoutBytes) return parseCatFileBytes(result.stdoutBytes)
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

// Under the writer lock a previous attempt can no longer be using its scratch files.
// The index may still belong to a pending publication until recovery has finished.
const scratchName =
  /^omo-(checkout|index)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(\.input)?$/

export async function removeAbandonedFiles(dir: string, kind: "checkout" | "index") {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const match = scratchName.exec(entry.name)
    if (match?.[1] !== kind) continue
    if (kind === "checkout" ? !entry.isDirectory() || match[2] : !entry.isFile()) continue
    await rm(join(dir, entry.name), { recursive: kind === "checkout", force: true }).catch(() => undefined)
  }
}

export async function withPreparedFiles<T>(
  tree: PublicationTarget,
  changes: Change[],
  run: (plan: PreparedChange[]) => Promise<T>,
) {
  const dir = tree.parent.dir
  const common = dirname(tree.commonConfigPath)
  await removeAbandonedFiles(common, "checkout")
  const scratch = join(common, "omo-checkout-" + randomUUID())
  const prepared: PreparedChange[] = []
  await mkdir(scratch)
  try {
    tree.afterPublicationWrite?.()
    const plain = await plainBlobs(tree, changes)
    for (const change of changes) {
      const { path, before, after, mode } = change
      const source = before ? path : changes.find((item) => !item.after && item.before === after)?.path
      const original = source ? await inspect(dir, source) : undefined
      const save = async (data: Buffer, oid: string): Promise<Version> => {
        const file = join(scratch, randomUUID())
        await writeFile(file, data, { flag: "wx", mode: 0o600 })
        tree.afterPublicationWrite?.()
        await chmod(file, original ? Number(original.mode) & 0o777 : mode & 0o700)
        tree.afterPublicationWrite?.()
        return { hash: hashBytes(data), file, oid }
      }
      const prior = before ? (plain?.get(before) ?? (await checkout(tree, path, before))) : undefined
      const data = after ? (plain?.get(after) ?? (await checkout(tree, path, after))) : undefined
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

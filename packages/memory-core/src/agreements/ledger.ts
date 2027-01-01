import { basename, dirname, join, resolve } from "node:path"
import { mkdir } from "../fs/resilient"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import { gitPath } from "../git/git-dir"
import { REPO_DIRNAME, RUNTIME_DIRNAME } from "../identity/layout"
import { createLockRecord, memoryWriterLockPath, withLock } from "../locks"
import type { MemoryWriteLock } from "../tools/commit-write"
import type { AdmissionResult } from "./admission"
import type { Decision } from "./decide"
import { calculate, ledgerInput, renderChange } from "./images"
import { AGREEMENTS_LOG_PATH, type Op } from "./ops"
import { publish, readImage } from "./publication"
import { AGREEMENT_RULES_VERSION, AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY } from "./types"

export type Ledger = ReturnType<typeof calculate>
const cacheKey = Symbol.for("omo.memory.agreements.blobs.v" + AGREEMENT_RULES_VERSION)
type Cache = Map<string, Promise<Ledger>>
const shared = globalThis as typeof globalThis & { [cacheKey]?: Cache }

export async function readLedger(
  repo: GitMemoryRepo,
  revision = "HEAD",
  { threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold } = {},
): Promise<Ledger> {
  const tree = await repo.lsTreeBlobs(revision)
  const picture = tree.find((entry) => entry.path === AGREEMENTS_PATH)?.oid
  const log = tree.find((entry) => entry.path === AGREEMENTS_LOG_PATH)?.oid
  const key = JSON.stringify([resolve(repo.dir), log, picture, threshold])
  const cache = (shared[cacheKey] ??= new Map())
  const cached = cache.get(key)
  if (cached) return structuredClone(await cached)
  const pending = Promise.all([readImage(repo, log), readImage(repo, picture)]).then(([log, picture]) =>
    calculate({ log, picture }, threshold),
  )
  cache.set(key, pending)
  if (cache.size > 2) cache.delete(cache.keys().next().value ?? "")
  pending.catch(() => {
    if (cache.get(key) === pending) cache.delete(key)
  })
  return structuredClone(await pending)
}

type Provenance = { sessionId: string; userTurns: number }

export async function changeLedger<T extends Decision | AdmissionResult>(
  repo: GitMemoryRepo,
  author: GitCommitAuthor,
  decide: (ops: readonly Op[], picture: string | undefined) => T | Promise<T>,
  {
    threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
    locksDir,
    lock,
    provenance,
    writer = "human-command",
  }: {
    writer?: "agreement-questions" | "memory-tool" | "human-command"
    provenance?: Provenance
    threshold?: number
    locksDir?: string
    lock?: MemoryWriteLock
  } = {},
) {
  const write = async () => {
    const subject = "Update working agreements"
    const message = [
      subject,
      "",
      "Omo-Writer: " + writer,
      ...(provenance ? ["Omo-Session: " + provenance.sessionId, "Omo-Turn: " + provenance.userTurns] : []),
    ].join("\n")
    const result = await publish(repo, author, async (before) => {
      const value = await decide(ledgerInput(before).ops, before.picture)
      return { value, message, ...(value.ops.length && { images: renderChange(before, value, threshold) }) }
    })
    if (!result?.value) throw new Error("Missing agreement decision")
    return { ...result.value, sha: result.sha, subject, affectedPaths: result.affectedPaths }
  }
  return lock ? lock("memory-write", write) : withLedgerLock(repo, locksDir, write)
}

export async function withLedgerLock<T>(
  repo: GitMemoryRepo,
  locksDir: string | undefined,
  fn: () => Promise<T>,
  waitTimeoutMs = 0,
) {
  const locks =
    locksDir ??
    (basename(repo.dir) === REPO_DIRNAME
      ? join(dirname(repo.dir), RUNTIME_DIRNAME, "locks")
      : gitPath(repo.dir, "omo-locks"))
  await mkdir(locks, { recursive: true, mode: 0o700 })
  return withLock(memoryWriterLockPath(locks), await createLockRecord("agreements"), fn, { waitTimeoutMs })
}

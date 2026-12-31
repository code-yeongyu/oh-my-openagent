import { randomUUID } from "node:crypto"
import { basename, dirname, join, resolve } from "node:path"
import { mkdir, readFile, rename, rm, writeFile } from "../fs/resilient"
import { FactsMutationTransaction } from "../facts/recovery-mutation"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import { REPO_DIRNAME, RUNTIME_DIRNAME } from "../identity/layout"
import { syncJournalDirectory } from "../journal/fsync"
import { createLockRecord, memoryWriterLockPath, withLock } from "../locks"
import { provenanceStrippedTrailers, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import type { Decision } from "./decide"
import { calculate, ledgerInput, reconcile, renderChange, type Images, type RequiredImages } from "./images"
import { AGREEMENTS_LOG_PATH, type Op } from "./ops"
import { ledgerPaths, planImages, readImages, sameLedgerInput, stillMatches } from "./publication"
import { AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY } from "./types"

export type Ledger = ReturnType<typeof calculate>
const cacheKey = Symbol.for("omo.memory.agreements.blobs.v1")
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
  if (cached) return cached
  const pending = repo.readBlobs([log, picture].filter((oid) => oid !== undefined)).then((blobs) => {
    function read(oid?: string) {
      if (!oid) return
      const value = blobs.get(oid)
      if (value === undefined) throw new Error("Missing agreement blob " + oid)
      return value
    }
    return calculate({ log: read(log), picture: read(picture) }, threshold)
  })
  cache.set(key, pending)
  if (cache.size > 2) cache.delete(cache.keys().next().value ?? "")
  pending.catch(() => {
    if (cache.get(key) === pending) cache.delete(key)
  })
  return pending
}

interface Pending {
  version: 1
  before: Images
  plan: RequiredImages
  threshold: number
}

async function loadPending(path: string): Promise<Pending | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8"))
    if (
      value?.version !== 1 ||
      !value.before ||
      typeof value.plan?.log !== "string" ||
      typeof value.plan.picture !== "string"
    )
      throw new TypeError("Invalid agreement command recovery")
    return value
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
}

async function savePending(path: string, pending: Pending) {
  const temporary = path + "." + randomUUID()
  await writeFile(temporary, JSON.stringify(pending), { flag: "wx", flush: true, mode: 0o600 })
  await rename(temporary, path)
  await syncJournalDirectory(dirname(path))
}

type Decide = (ops: readonly Op[], picture: string | undefined) => Decision | Promise<Decision>

async function publish(
  repo: GitMemoryRepo,
  author: GitCommitAuthor,
  path: string,
  threshold: number,
  decide?: Decide,
  recovery?: Pending,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await repo.statusAfterSwapRecovery()
    const states = await repo.pathState.captureAll(ledgerPaths)
    const before = await readImages(repo, states)
    const decision = await decide?.(ledgerInput(before).ops, before.picture)
    if (!recovery && !decision?.ops.length) {
      if (!(await sameLedgerInput(repo, states))) continue
      return { decision }
    }
    const plan = recovery
      ? reconcile(before, recovery.before, recovery.plan, recovery.threshold)
      : renderChange(before, decision ?? { ops: [] }, threshold)
    const paths = await planImages(repo, states, plan)
    if (!(await stillMatches(repo, paths, "pre"))) continue
    if (before.log === plan.log && before.picture === plan.picture && !(await repo.status(ledgerPaths)).trim()) {
      if (recovery) await rm(path)
      return { decision }
    }
    if (!recovery) await savePending(path, { version: 1, before, plan, threshold })
    const transaction = new FactsMutationTransaction(repo, { paths }, states)
    let sha: string
    try {
      await transaction.applyPostState()
      if (!(await stillMatches(repo, paths, "post"))) {
        await transaction.rollback()
        if (!recovery) await rm(path)
        continue
      }
      const stripped = strippedLegacyUserHeader(before.picture, plan.picture) ? [AGREEMENTS_PATH] : []
      const message = [
        "Update working agreements",
        "",
        "Omo-Writer: human-command",
        ...provenanceStrippedTrailers(stripped),
      ]
      sha = (await repo.commitPrepared(ledgerPaths, message.join("\n"), author)).sha
    } catch (error) {
      await transaction.rollback()
      if (
        !recovery &&
        error instanceof Error &&
        (error.name === "MemorySecretError" || error.name === "GitCommandError")
      ) {
        await rm(path)
      }
      if (error instanceof Error && error.name === "FactsOwnershipLostError") {
        if (!recovery) await rm(path)
        continue
      }
      throw error
    }
    await rm(path)
    await syncJournalDirectory(dirname(path))
    return { decision, sha }
  }
  throw new Error("Agreement files changed during three write attempts")
}

export async function changeLedger(
  repo: GitMemoryRepo,
  author: GitCommitAuthor,
  decide: Decide,
  {
    threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
    locksDir,
  }: { threshold?: number; locksDir?: string } = {},
) {
  const git = join(repo.dir, ".git")
  const locks =
    locksDir ??
    (basename(repo.dir) === REPO_DIRNAME ? join(dirname(repo.dir), RUNTIME_DIRNAME, "locks") : join(git, "omo-locks"))
  await mkdir(locks, { recursive: true, mode: 0o700 })
  return withLock(memoryWriterLockPath(locks), await createLockRecord("agreements"), async () => {
    const path = join(git, "omo-agreement-recovery.json")
    const pending = await loadPending(path)
    if (pending) await publish(repo, author, path, threshold, undefined, pending)
    await repo.cleanCheck()
    const { decision, sha } = await publish(repo, author, path, threshold, decide)
    if (!decision) throw new Error("Missing agreement decision")
    return { ...decision, sha }
  })
}

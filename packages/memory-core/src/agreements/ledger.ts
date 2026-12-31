import { randomUUID } from "node:crypto"
import { basename, dirname, join, resolve } from "node:path"
import { existsSync, mkdir, readFile, rename, rm, writeFile } from "../fs/resilient"
import { assertNoUnrelatedChanges } from "../git/repo-status"
import { finishPublication, publishVerified, settlePublication } from "./publish-verified"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import { REPO_DIRNAME, RUNTIME_DIRNAME } from "../identity/layout"
import { syncJournalDirectory } from "../journal/fsync"
import { createLockRecord, memoryWriterLockPath, withLock } from "../locks"
import { provenanceStrippedTrailers, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import { decideCommand, decideMessage, type Decision } from "./decide"
import { calculate, ledgerInput, reconcile, renderChange, type Images, type RequiredImages } from "./images"
import { AGREEMENTS_LOG_PATH, type Op } from "./ops"
import { ledgerPaths, planImages, readImage, readSurfaces, sameLedgerInput } from "./publication"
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
  if (revision === "HEAD" && existsSync(join(repo.dir, ".git", "omo-agreement-publication.json")))
    await withLedgerLock(repo, undefined, () => settlePublication(repo))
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

interface Pending {
  sha?: string
  intent?: Decision["intent"]
  provenance?: Provenance | undefined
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
  provenance = recovery?.provenance,
): Promise<{ decision: Decision | undefined; sha?: string | undefined }> {
  let decision: Decision | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    await finishPublication(repo)
    await assertNoUnrelatedChanges(repo.dir, ledgerPaths, () => repo.statusAfterSwapRecovery())
    const parent = await repo.head()
    if (!parent) throw new Error("Missing agreement HEAD")
    const states = await repo.pathState.captureAll(ledgerPaths)
    const owned = recovery ? await planImages(repo, states, recovery.plan) : []
    const before = await readSurfaces(repo, parent, states, owned, false)
    if (!recovery) decision = await decide?.(ledgerInput(before).ops, before.picture)
    if (!recovery && !decision?.ops.length) {
      if (!(await sameLedgerInput(repo, states)) || (await repo.head()) !== parent) continue
      return { decision }
    }
    const plan = recovery
      ? reconcile(before, recovery.before, recovery.plan, recovery.threshold)
      : renderChange(before, decision ?? { ops: [] }, threshold)
    const paths = await planImages(repo, states, plan)
    if (before.log === plan.log && before.picture === plan.picture && !(await repo.status(ledgerPaths)).trim()) {
      if (recovery) await rm(path)
      return { decision }
    }
    const stripped = strippedLegacyUserHeader(before.picture, plan.picture) ? [AGREEMENTS_PATH] : []
    const message = [
      "Update working agreements",
      "",
      "Omo-Writer: human-command",
      ...(provenance ? ["Omo-Session: " + provenance.sessionId, "Omo-Turn: " + provenance.userTurns] : []),
      ...provenanceStrippedTrailers(stripped),
    ]
    const pending: Pending = { version: 1, before, plan, threshold, provenance }
    const save = (sha: string) => savePending(path, { ...pending, sha, intent: decision?.intent })
    const result = await publishVerified(repo, parent, paths, message.join("\n"), author, recovery ? undefined : save)
    if (!result) {
      if (!recovery) await rm(path, { force: true })
      continue
    }
    await rm(path)
    await syncJournalDirectory(dirname(path))
    return { decision, sha: result }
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
    provenance,
  }: { provenance?: Provenance; threshold?: number; locksDir?: string } = {},
) {
  return withLedgerLock(repo, locksDir, async () => {
    const path = join(repo.dir, ".git", "omo-agreement-recovery.json")
    await repo.prepareWrite()
    const pending = await loadPending(path)
    if (pending) {
      const { intent, sha } = pending
      const status = sha && intent ? (await repo.git.result(["merge-base", "--is-ancestor", sha, "HEAD"])).code : 0
      if (status === 1 && intent) {
        // The process stopped before the ref moved. Only the request is durable.
        const retry: Decide = (ops, picture) =>
          "command" in intent
            ? decideCommand(ops, intent.command, intent.now)
            : decideMessage(ops, intent.message, intent, picture)
        await publish(repo, author, path, pending.threshold, retry, undefined, pending.provenance)
        await rm(path, { force: true })
      } else if (status === 0) await publish(repo, author, path, pending.threshold, undefined, pending)
      else throw new Error("Cannot verify interrupted agreement command")
    }
    const { decision, sha } = await publish(repo, author, path, threshold, decide, undefined, provenance)
    if (!decision) throw new Error("Missing agreement decision")
    return { ...decision, sha }
  })
}

async function withLedgerLock<T>(repo: GitMemoryRepo, locksDir: string | undefined, fn: () => Promise<T>) {
  const git = join(repo.dir, ".git")
  const locks =
    locksDir ??
    (basename(repo.dir) === REPO_DIRNAME ? join(dirname(repo.dir), RUNTIME_DIRNAME, "locks") : join(git, "omo-locks"))
  await mkdir(locks, { recursive: true, mode: 0o700 })
  return withLock(memoryWriterLockPath(locks), await createLockRecord("agreements"), fn)
}

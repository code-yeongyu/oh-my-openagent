import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { FactsQueue, GitMemoryRepo, parseFactsExtractionJsonl } from "@oh-my-opencode/memory-core"
import { reconcileAppliedFactsBatches } from "./facts-applied-reconcile"
import { appliedFactsDir } from "./facts-batch-apply"
import type { FactsRunLedger } from "./facts-runner-types"
import { FactsExtractorRunner, fixture, onlyRunDir, runnerOptions } from "./facts-runner.test-support"

class CrashingQueue extends FactsQueue {
  override async markConsumed(): Promise<void> {
    throw new Error("injected crash")
  }
}

async function git(dir: string, ...argv: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...argv], { cwd: dir, stdout: "pipe", stderr: "inherit" })
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  expect(code).toBe(0)
  return output.trim()
}

/** A session that ended while its facts commit ran: the batch is staged and one file is still renamed aside. */
async function interruptedCommit() {
  const { root, identity, queue } = await fixture()
  const dir = identity.paths.repo
  const crashing = new CrashingQueue({ identityPaths: identity.paths })
  const writer = new FactsExtractorRunner(runnerOptions(root, identity, crashing, "fact"))
  await expect(writer.launchPending()).rejects.toThrow("injected crash")
  const note = await git(dir, "show", "--name-only", "--format=", "HEAD")
  await git(dir, "reset", "--soft", "HEAD~1")
  const dead = Bun.spawn(["true"])
  await dead.exited
  await rename(join(dir, note), join(dir, dirname(note), `.${basename(note)}.omo-moved-${dead.pid}-${randomUUID()}`))
  return { root, identity, queue, runDir: await onlyRunDir(identity) }
}

/** Reconciles once while another process works in the repository, and once after it exited. */
async function reconcileAround(dir: string, reconcile: () => Promise<unknown>, whileWaiting: () => void) {
  const orphan = Bun.spawn(["sleep", "60"], { cwd: dir })
  try {
    await reconcile()
    whileWaiting()
  } finally {
    orphan.kill()
    await orphan.exited
  }
  await reconcile()
  const repo = new GitMemoryRepo({ dir, agentId: "facts-agent" })
  expect((await repo.log()).filter((commit) => commit.trailers["Omo-Facts-Batch"] !== undefined)).toHaveLength(1)
  expect(await repo.status()).toBe("")
}

// win32 cannot list the processes that work in a repository, so it never waits for one.
describe.skipIf(process.platform === "win32")("a facts commit that was interrupted", () => {
  test("#given another process still works in the repository #when the extractor run is reconciled #then its batch lands once that process exits", async () => {
    const { root, identity, queue, runDir } = await interruptedCommit()

    await reconcileAround(
      identity.paths.repo,
      () => new FactsExtractorRunner(runnerOptions(root, identity, queue, "fact")).reconcilePending(),
      () => expect(existsSync(join(runDir, "final.json"))).toBe(false),
    )

    expect(await queue.listPending()).toHaveLength(0)
  }, 30_000)

  test("#given another process still works in the repository #when an onboarding apply is reconciled #then its batch lands once that process exits", async () => {
    const { identity, runDir } = await interruptedCommit()
    const {
      pid: _pid,
      processStart: _start,
      ...ledger
    } = JSON.parse(await readFile(join(runDir, "ledger.json"), "utf8")) as FactsRunLedger
    const records = parseFactsExtractionJsonl(await readFile(join(runDir, "extraction.jsonl"), "utf8"))
    const envelope = join(appliedFactsDir(identity.paths.facts), ledger.batchId)
    await mkdir(envelope, { recursive: true })
    await writeFile(join(envelope, "ledger.json"), JSON.stringify(ledger))
    await writeFile(join(envelope, "request.json"), JSON.stringify({ records, people: ledger.applyRecovery?.people }))
    await rm(runDir, { recursive: true })

    await reconcileAround(
      identity.paths.repo,
      () => reconcileAppliedFactsBatches({ identity, withWriterLock: (operation) => operation() }),
      () => expect(existsSync(envelope)).toBe(true),
    )

    expect(existsSync(envelope)).toBe(false)
  }, 30_000)
})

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

/**
 * A facts commit that stopped half way: the batch is staged and one file is still renamed aside by `writer`, which runs.
 * The live writer makes the reconcile wait on every host. A process that only works in the repository would not: the scan
 * for those has no answer where a same-uid process hides its cwd (ssh-agent, gpg-agent).
 */
async function interruptedCommit() {
  const { root, identity, queue } = await fixture()
  const dir = identity.paths.repo
  const crashing = new CrashingQueue({ identityPaths: identity.paths })
  const extractor = new FactsExtractorRunner(runnerOptions(root, identity, crashing, "fact"))
  await expect(extractor.launchPending()).rejects.toThrow("injected crash")
  const note = await git(dir, "show", "--name-only", "--format=", "HEAD")
  await git(dir, "reset", "--soft", "HEAD~1")
  const writer = Bun.spawn(["sleep", "60"])
  await rename(join(dir, note), join(dir, dirname(note), `.${basename(note)}.omo-moved-${writer.pid}-${randomUUID()}`))
  return { root, identity, queue, writer, runDir: await onlyRunDir(identity) }
}

/** Reconciles once while the writer runs, and once after it exited. */
async function reconcileAround(
  dir: string,
  writer: Bun.Subprocess,
  reconcile: () => Promise<unknown>,
  whileWaiting: () => void,
) {
  try {
    await reconcile()
    whileWaiting()
  } finally {
    writer.kill()
    await writer.exited
  }
  await reconcile()
  const repo = new GitMemoryRepo({ dir, agentId: "facts-agent" })
  expect((await repo.log()).filter((commit) => commit.trailers["Omo-Facts-Batch"] !== undefined)).toHaveLength(1)
  expect(await repo.status()).toBe("")
}

// The writer is a POSIX `sleep`.
describe.skipIf(process.platform === "win32")("a facts commit that was interrupted", () => {
  test("#given the writer of the commit still runs #when the extractor run is reconciled #then its batch lands once the writer exits", async () => {
    const { root, identity, queue, writer, runDir } = await interruptedCommit()

    await reconcileAround(
      identity.paths.repo,
      writer,
      () => new FactsExtractorRunner(runnerOptions(root, identity, queue, "fact")).reconcilePending(),
      () => expect(existsSync(join(runDir, "final.json"))).toBe(false),
    )

    expect(await queue.listPending()).toHaveLength(0)
  })

  test("#given the writer of the commit still runs #when an onboarding apply is reconciled #then its batch lands once the writer exits", async () => {
    const { identity, writer, runDir } = await interruptedCommit()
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
      writer,
      () => reconcileAppliedFactsBatches({ identity, withWriterLock: (operation) => operation() }),
      () => expect(existsSync(envelope)).toBe(true),
    )

    expect(existsSync(envelope)).toBe(false)
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import {
  GitMemoryRepo,
  buildDefaultSeedFiles,
  buildIdentityPaths,
  resolveHooksDir,
  type FactsPeopleRouting,
  type MemoryIdentity,
} from "@oh-my-opencode/memory-core"

import { createMemoryIdentityContext } from "./context"
import { applyMemoryFacts } from "./facts-apply-runtime"
import { reconcileAppliedFactsBatches } from "./facts-applied-reconcile"
import { applyFactsWithRetriesUnderLock, withFactsWriterLock } from "./facts-batch-apply"
import { remainingTestTime, useTestTimeout } from "../../../../../test-support/test-deadline"

const PEOPLE: FactsPeopleRouting = { enabled: true, maxEntries: 40, maxEntryChars: 200 }
const PROJECT = { scope: "project" as const, text: "The project runs tests with bun.", date: "2026-10-18" }
const CHILD = resolve(import.meta.dir, "facts-applied-reconcile-child.ts")
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function memory(): Promise<{
  readonly root: string
  readonly identity: MemoryIdentity
  readonly repo: GitMemoryRepo
}> {
  const root = await mkdtemp(join(tmpdir(), "omo-facts-applied-"))
  roots.push(root)
  const identity: MemoryIdentity = {
    id: "apply-agent",
    safeSlug: "apply-agent",
    paths: buildIdentityPaths(root, "apply-agent"),
  }
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  return { root, identity, repo }
}

// The startup bundle and the onboarding sidecar each carry their own copy of memory-core (#18340).
async function separateMemoryCore(root: string): Promise<typeof import("@oh-my-opencode/memory-core")> {
  const built = await Bun.build({
    entrypoints: [Bun.resolveSync("@oh-my-opencode/memory-core", import.meta.dir)],
    target: "bun",
    outdir: join(root, "startup-copy"),
  })
  const entry = built.outputs[0]
  if (!built.success || entry === undefined) throw new AggregateError(built.logs, "memory-core copy did not build")
  const copy: typeof import("@oh-my-opencode/memory-core") = await import(entry.path)
  expect(copy.GitMemoryRepo).not.toBe(GitMemoryRepo)
  return copy
}

async function halfWrittenBatch(identity: MemoryIdentity, repo: GitMemoryRepo): Promise<string> {
  const preCommit = await installRejectingHook(repo.dir)
  const batchId = randomUUID()
  await expect(
    applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE }),
  ).rejects.toThrow()
  await rm(preCommit)
  return batchId
}

async function batchCommits(repo: GitMemoryRepo, batchId: string): Promise<number> {
  return (await repo.log()).filter((commit) => commit.trailers["Omo-Facts-Batch"] === batchId).length
}

async function installRejectingHook(repoPath: string): Promise<string> {
  const hooksDir = resolveHooksDir(repoPath)
  const preCommit = join(hooksDir, "pre-commit")
  await mkdir(hooksDir, { recursive: true })
  await writeFile(preCommit, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  return preCommit
}

function runChild(root: string, runtime?: string): Promise<{ readonly code: number | null; readonly output: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CHILD, root, ...(runtime === undefined ? [] : [runtime])], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let output = ""
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString()
    })
    const timer = setTimeout(() => {
      child.kill()
      rejectRun(new Error(`reconcile child did not exit within the test budget: ${output}`))
    }, remainingTestTime())
    child.on("error", (error) => {
      clearTimeout(timer)
      rejectRun(error)
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      resolveRun({ code, output })
    })
  })
}

// Storage/recovery contract (#10481): an onboarding apply keeps the extractor's crash recovery.
describe("facts/applied recovery envelopes", () => {
  test("#given a clean apply #when it commits #then its recovery envelope is removed", async () => {
    const { identity, repo } = await memory()
    const batchId = randomUUID()
    const applied = await applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE })

    expect(applied?.outcome).toBe("committed")
    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(existsSync(join(identity.paths.facts, "applied", batchId))).toBe(false)
  }, 60_000)

  test("#given an apply that throws mid-write #when a fresh process reconciles memory #then the kept envelope settles into one commit and is removed", async () => {
    useTestTimeout(60_000)
    const { root, identity, repo } = await memory()
    const preCommit = await installRejectingHook(repo.dir)

    const batchId = randomUUID()
    await expect(
      applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE }),
    ).rejects.toThrow()

    const envelope = join(identity.paths.facts, "applied", batchId)
    const ledger = JSON.parse(await readFile(join(envelope, "ledger.json"), "utf8")) as { applyRecovery?: unknown }
    expect(ledger.applyRecovery).toBeDefined()
    expect(await batchCommits(repo, batchId)).toBe(0)

    await rm(preCommit)
    const run = await runChild(root)
    expect(run).toEqual({ code: 0, output: "" })

    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(existsSync(envelope)).toBe(false)
    expect(await readdir(join(identity.paths.facts, "applied"))).toEqual([])
  }, 60_000)

  test("#given a kept Git lock #when maintenance runs #then it warns and waits for a later pass to commit once", async () => {
    const { root, identity, repo } = await memory()
    const batchId = await halfWrittenBatch(identity, repo)
    const envelope = join(identity.paths.facts, "applied", batchId)
    const ledger = join(envelope, "ledger.json")
    const lock = join(repo.dir, ".git", "HEAD.lock")
    await writeFile(lock, "")

    for (const pass of [1, 2]) {
      const result = await runChild(root)
      expect(result.code, `maintenance pass ${pass}: ${result.output}`).toBe(3)
      expect(result.output).toContain(`/memory unlock ${lock}`)
      expect(existsSync(lock)).toBe(true)
      expect(JSON.parse(await readFile(ledger, "utf8")).applyRecovery).toBeDefined()
      expect(await batchCommits(repo, batchId)).toBe(0)
    }

    await rm(lock)
    expect(await runChild(root)).toEqual({ code: 0, output: "" })
    expect(existsSync(envelope)).toBe(false)
    expect(await runChild(root)).toEqual({ code: 0, output: "" })
    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(await repo.status()).toBe("")
  })

  test("#given a half-written batch #when a maintenance pass fails for another reason #then the plan stays, new facts are not held up, and a later pass commits once", async () => {
    // given
    const { root, identity, repo } = await memory()
    const batchId = await halfWrittenBatch(identity, repo)
    const envelope = join(identity.paths.facts, "applied", batchId)
    const preCommit = await installRejectingHook(repo.dir)
    // when
    const failed = await runChild(root)
    // then
    expect(failed.code, failed.output).toBe(0)
    expect(failed.output).toContain(batchId)
    expect(JSON.parse(await readFile(join(envelope, "ledger.json"), "utf8")).applyRecovery).toBeDefined()
    expect(await batchCommits(repo, batchId)).toBe(0)
    await rm(preCommit)
    expect(await runChild(root)).toEqual({ code: 0, output: "" })
    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(existsSync(envelope)).toBe(false)
  })

  test("#given two half-written batches for the same month #when maintenance runs after another note was committed there #then all three notes stand once", async () => {
    // given
    const { root, identity, repo } = await memory()
    const month = { ...PROJECT, text: "The kiln opens at nine." }
    await applyFactsWithRetriesUnderLock({ identity, batchId: randomUUID(), records: [month], people: PEOPLE })
    const preCommit = await installRejectingHook(repo.dir)
    const texts = ["The press moved to hall two.", "The glaze room closes on Mondays."]
    const batches = texts.map((text) => ({ batchId: randomUUID(), records: [{ ...PROJECT, text }] }))
    for (const batch of batches)
      await expect(applyFactsWithRetriesUnderLock({ identity, ...batch, people: PEOPLE })).rejects.toThrow()
    await rm(preCommit)
    await applyFactsWithRetriesUnderLock({
      identity,
      batchId: randomUUID(),
      records: [{ ...PROJECT, text: "The van is blue." }],
      people: PEOPLE,
    })
    // when
    const run = await runChild(root)
    // then
    expect(run).toEqual({ code: 0, output: "" })
    for (const { batchId } of batches) expect(await batchCommits(repo, batchId)).toBe(1)
    const note = await readFile(join(repo.dir, "notes", "facts", "2026-10.md"), "utf8")
    for (const text of [month.text, ...texts, "The van is blue."]) expect(note.split(text)).toHaveLength(2)
    expect(await repo.status()).toBe("")
  })

  test.each(["another line", "another note", "its removal"])(
    "#given a write stopped in the middle and adopted by hand with %s #when maintenance runs #then it is not written again",
    async (next) => {
      // given
      const { root, identity, repo } = await memory()
      await applyFactsWithRetriesUnderLock({ identity, batchId: randomUUID(), records: [PROJECT], people: PEOPLE })
      const preCommit = await installRejectingHook(repo.dir)
      const batchId = randomUUID()
      const text = "The press moved to hall two."
      const records = [{ ...PROJECT, text }]
      await expect(applyFactsWithRetriesUnderLock({ identity, batchId, records, people: PEOPLE })).rejects.toThrow()
      await rm(preCommit)
      const relative = "notes/facts/2026-10.md"
      const path = join(repo.dir, relative)
      const author = { agentId: identity.id, authorName: "Owner" }
      const before = await readFile(path, "utf8")
      const planned = JSON.parse(
        await readFile(join(identity.paths.facts, "applied", batchId, "ledger.json"), "utf8"),
      ).applyRecovery.paths.find((entry: { path: string }) => entry.path === relative)
      const written = await repo.pathState.readBlob(planned.post.index.oid)
      expect(written).toContain(text)
      await writeFile(path, written + (next === "another line" ? "- typed by hand\n" : ""))
      await repo.commitWrite([relative], "adopt", author)
      if (next === "another note")
        await applyFactsWithRetriesUnderLock({
          identity,
          batchId: randomUUID(),
          records: [{ ...PROJECT, text: "The van is blue." }],
          people: PEOPLE,
        })
      if (next === "its removal") {
        await writeFile(path, before + "- typed by hand\n")
        await repo.commitWrite([relative], "remove the note", author)
      }
      // when
      await runChild(root)
      // then
      expect((await readFile(path, "utf8")).split(text)).toHaveLength(next === "its removal" ? 1 : 2)
      expect(await batchCommits(repo, batchId)).toBe(0)
      expect(await repo.status()).toBe("")
    },
  )

  test.each(["one of its notes", "a longer note that begins the same", "words the file already held"])(
    "#given a write stopped in the middle #when another commit holds %s #then the note that is missing is still written",
    async (held) => {
      // given
      const { root, identity, repo } = await memory()
      const apply = (texts: readonly string[], batchId = randomUUID()) =>
        applyFactsWithRetriesUnderLock({
          identity,
          batchId,
          records: texts.map((text) => ({ ...PROJECT, text })),
          people: PEOPLE,
        })
      const first = held === "words the file already held" ? "Uses bun" : "The press moved"
      const missing = held === "one of its notes" ? "Deploys on Friday" : first
      await apply([held === "words the file already held" ? "Uses bun for tests" : "The kiln opens at nine"])
      const preCommit = await installRejectingHook(repo.dir)
      const batchId = randomUUID()
      await expect(apply([first, "Deploys on Friday"], batchId)).rejects.toThrow()
      await rm(preCommit)
      await apply([
        held === "one of its notes"
          ? first
          : held.startsWith("a longer")
            ? "The press moved to hall two"
            : "The van is blue",
      ])
      // when
      await runChild(root)
      // then
      expect(await batchCommits(repo, batchId)).toBe(1)
      const lines = (await readFile(join(repo.dir, "notes/facts/2026-10.md"), "utf8")).split("\n")
      const withText = (text: string) => lines.filter((line) => new RegExp(`${text}(?! (to|for))`).test(line))
      expect(withText(missing)).toHaveLength(1)
      expect(withText("Deploys on Friday")).toHaveLength(1)
    },
  )

  test.each(["project", "person"])(
    "#given a write over two files stopped in the middle #when only the %s note was adopted #then the other one is still written",
    async (landed) => {
      // given
      const { root, identity, repo } = await memory()
      const preCommit = await installRejectingHook(repo.dir)
      const batchId = randomUUID()
      const person = {
        scope: "person" as const,
        text: "Mina reviews the glaze orders.",
        date: PROJECT.date,
        person: { name: "Mina", aliases: [] },
      }
      await expect(
        applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT, person], people: PEOPLE }),
      ).rejects.toThrow()
      await rm(preCommit)
      const ledger = JSON.parse(await readFile(join(identity.paths.facts, "applied", batchId, "ledger.json"), "utf8"))
      const planned: { path: string; text: string }[] = await Promise.all(
        ledger.applyRecovery.paths.map(async (entry: { path: string; post: { index: { oid: string } } }) => ({
          path: entry.path,
          text: await repo.pathState.readBlob(entry.post.index.oid),
        })),
      )
      const holding = (text: string) => planned.find((file) => file.text.includes(text))
      const adopted = holding(landed === "project" ? PROJECT.text : person.text)
      const other = landed === "project" ? person.text : PROJECT.text
      if (adopted === undefined || adopted === holding(other)) throw new Error("the batch must span two files")
      await mkdir(join(repo.dir, adopted.path, ".."), { recursive: true })
      await writeFile(join(repo.dir, adopted.path), adopted.text)
      await repo.commitWrite([adopted.path], "adopt", { agentId: identity.id, authorName: "Owner" })
      // when
      await runChild(root)
      // then
      const path = holding(other)?.path ?? ""
      expect((await readFile(join(repo.dir, path), "utf8")).split(other)).toHaveLength(2)
      expect(await repo.status()).toBe("")
    },
  )

  test.each(["untouched", "changed by another commit"])(
    "#given a kept plan whose files are %s #when a running process still owns a leftover of another write #then the plan waits and is written once afterwards",
    async (files) => {
      // given
      const { root, identity, repo } = await memory()
      const note = (text: string) => [{ ...PROJECT, text }]
      const write = (batchId: string, records: ReturnType<typeof note>) =>
        applyFactsWithRetriesUnderLock({ identity, batchId, records, people: PEOPLE })
      await write(randomUUID(), note("The kiln opens at nine."))
      const preCommit = await installRejectingHook(repo.dir)
      const batchId = randomUUID()
      await expect(write(batchId, note("The press moved to hall two."))).rejects.toThrow()
      await rm(preCommit)
      if (files === "untouched") {
        await writeFile(join(repo.dir, "notes", "unrelated.md"), "---\ndescription: Unrelated\n---\n\nbody\n")
        await repo.commitWrite(["notes/unrelated.md"], "unrelated write", { agentId: identity.id, authorName: "Other" })
      } else await write(randomUUID(), note("The van is blue."))
      const owner = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdin: "pipe" })
      const leftover = join(repo.dir, "notes", `.unrelated.md.omo-moved-${owner.pid}-${randomUUID()}`)
      await writeFile(leftover, "---\ndescription: Unrelated\n---\n\nolder body\n")
      try {
        // when
        const waiting = await runChild(root)
        // then
        expect(waiting.code, waiting.output).toBe(3)
        expect(existsSync(join(identity.paths.facts, "applied", batchId, "ledger.json"))).toBe(true)
        expect(await batchCommits(repo, batchId)).toBe(0)
      } finally {
        owner.kill()
        await owner.exited
      }
      await rm(leftover)
      expect(await runChild(root)).toEqual({ code: 0, output: "" })
      expect(await batchCommits(repo, batchId)).toBe(1)
    },
  )

  test("#given a half-written batch whose lazy part lacks a function #when maintenance runs #then the plan stays", async () => {
    // given
    const { root, identity, repo } = await memory()
    const batchId = await halfWrittenBatch(identity, repo)
    const failure = new TypeError("e is not a function")
    // when
    const pending = await reconcileAppliedFactsBatches({ identity, withWriterLock: () => Promise.reject(failure) })
    // then
    expect(pending).toBe(false)
    expect(existsSync(join(identity.paths.facts, "applied", batchId, "ledger.json"))).toBe(true)
    expect(await runChild(root)).toEqual({ code: 0, output: "" })
    expect(await batchCommits(repo, batchId)).toBe(1)
  })

  test("#given a half-written batch #when its month file has an edit nobody committed #then the edit stays as it is", async () => {
    // given
    const { root, identity, repo } = await memory()
    await applyFactsWithRetriesUnderLock({ identity, batchId: randomUUID(), records: [PROJECT], people: PEOPLE })
    const preCommit = await installRejectingHook(repo.dir)
    const batchId = randomUUID()
    const records = [{ ...PROJECT, text: "The press moved to hall two." }]
    await expect(applyFactsWithRetriesUnderLock({ identity, batchId, records, people: PEOPLE })).rejects.toThrow()
    await rm(preCommit)
    await writeFile(join(repo.dir, "notes", "unrelated.md"), "---\ndescription: Unrelated\n---\n\nbody\n")
    await repo.commitWrite(["notes/unrelated.md"], "unrelated write", { agentId: identity.id, authorName: "Other" })
    const path = join(repo.dir, "notes", "facts", "2026-10.md")
    const edited = (await readFile(path, "utf8")) + "- typed by hand\n"
    await writeFile(path, edited)
    // when
    await runChild(root)
    // then
    expect(await readFile(path, "utf8")).toBe(edited)
    expect(await batchCommits(repo, batchId)).toBe(0)
  })

  test("#given a batch refused as a secret #when maintenance runs #then its text does not stay on disk", async () => {
    // given
    const { root, identity } = await memory()
    const batchId = randomUUID()
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("")
    const records = [{ ...PROJECT, text: `The access key is ${key}.` }]
    await expect(applyFactsWithRetriesUnderLock({ identity, batchId, records, people: PEOPLE })).rejects.toThrow()
    // when
    await runChild(root)
    // then
    expect(existsSync(join(identity.paths.facts, "applied", batchId))).toBe(false)
  })

  test("#given a half-written batch whose plan is damaged #when maintenance runs #then it is removed with a warning", async () => {
    // given
    const { root, identity, repo } = await memory()
    const batchId = await halfWrittenBatch(identity, repo)
    const envelope = join(identity.paths.facts, "applied", batchId)
    const path = join(envelope, "ledger.json")
    const ledger = JSON.parse(await readFile(path, "utf8"))
    await writeFile(path, JSON.stringify({ ...ledger, applyRecovery: { ...ledger.applyRecovery, recordsHash: "0" } }))
    // when
    const run = await runChild(root)
    // then
    expect(run.output).toContain("ended without a commit")
    expect(existsSync(envelope)).toBe(false)
  })

  test.each(["missing", "outdated"])(
    "#given a half-written batch and a %s lazy runtime #when memory is reconciled #then it waits, and a working runtime finishes it",
    async (runtime) => {
      useTestTimeout(60_000)
      const { root, identity, repo } = await memory()
      const preCommit = await installRejectingHook(repo.dir)
      const batchId = randomUUID()
      await expect(
        applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE }),
      ).rejects.toThrow()
      await rm(preCommit)
      const envelope = join(identity.paths.facts, "applied", batchId)

      await runChild(root, runtime)
      expect(existsSync(envelope)).toBe(true)
      expect(await batchCommits(repo, batchId)).toBe(0)

      expect(await runChild(root)).toEqual({ code: 0, output: "" })
      expect(await batchCommits(repo, batchId)).toBe(1)
      expect(existsSync(envelope)).toBe(false)
      expect(await repo.status()).toBe("")
    },
  )

  test("#given a kept envelope #when a same-batchId retry finds the memory-write lock busy #then the envelope and its recovery survive for maintenance to finish", async () => {
    useTestTimeout(60_000)
    const { root, identity, repo } = await memory()
    const preCommit = await installRejectingHook(repo.dir)
    const batchId = randomUUID()
    await expect(
      applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE }),
    ).rejects.toThrow()
    await rm(preCommit)

    const envelope = join(identity.paths.facts, "applied", batchId)
    const retried = await withFactsWriterLock(
      identity.paths.locks,
      () => applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE }),
      1,
      "holder",
    )

    expect(retried).toBeUndefined()
    expect(existsSync(envelope)).toBe(true)
    const ledger = JSON.parse(await readFile(join(envelope, "ledger.json"), "utf8")) as {
      applyRecovery?: unknown
      pid?: number
    }
    expect(ledger.applyRecovery).toBeDefined()
    expect(ledger.pid).toBeUndefined()
    expect(await batchCommits(repo, batchId)).toBe(0)

    const run = await runChild(root)
    expect(run).toEqual({ code: 0, output: "" })
    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(existsSync(envelope)).toBe(false)
  }, 60_000)

  test("#given a kept envelope whose paths never left their pre-state #when an unrelated commit moves HEAD before the retry #then the retry re-plans and commits the batch (#15417)", async () => {
    useTestTimeout(60_000)
    const { root, identity, repo } = await memory()
    const preCommit = await installRejectingHook(repo.dir)
    const batchId = randomUUID()
    await expect(
      applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE }),
    ).rejects.toThrow()
    await rm(preCommit)
    const envelope = join(identity.paths.facts, "applied", batchId)
    const stored = JSON.parse(await readFile(join(envelope, "ledger.json"), "utf8")) as { headBeforeApply?: string }

    await writeFile(join(identity.paths.repo, "notes", "unrelated.md"), "---\ndescription: Unrelated\n---\n\nbody\n")
    await repo.commitWrite(["notes/unrelated.md"], "unrelated write", { agentId: identity.id, authorName: "Other" })
    expect(await repo.head()).not.toBe(stored.headBeforeApply)

    const retried = await applyFactsWithRetriesUnderLock({ identity, batchId, records: [PROJECT], people: PEOPLE })

    expect(retried?.outcome).toBe("committed")
    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(existsSync(envelope)).toBe(false)
  })

  test("#given a client batchId #when the same request is applied twice #then it commits once and the retry is answered from the receipt", async () => {
    const { identity, repo } = await memory()
    const context = createMemoryIdentityContext({
      identity: identity.id,
      identityPaths: identity.paths,
      binding: {} as never,
    })
    const batchId = randomUUID()
    const request = { records: [PROJECT], batchId }

    const first = await applyMemoryFacts({ context, people: PEOPLE, request })
    const second = await applyMemoryFacts({ context, people: PEOPLE, request })

    expect(first).toMatchObject({ outcome: "committed", batchId })
    expect(second).toEqual(first)
    expect(await batchCommits(repo, batchId)).toBe(1)
  }, 60_000)

  test("#given a batchId that is not a UUID v4 (here a path escape) #when applied #then it is refused before anything is written", async () => {
    const { identity, repo } = await memory()
    const context = createMemoryIdentityContext({
      identity: identity.id,
      identityPaths: identity.paths,
      binding: {} as never,
    })
    const head = await repo.head()

    const response = await applyMemoryFacts({
      context,
      people: PEOPLE,
      request: { records: [PROJECT], batchId: "../escape" },
    })

    expect(response).toMatchObject({ kind: "invalid" })
    expect(await repo.head()).toBe(head)
    expect(existsSync(join(identity.paths.facts, "applied"))).toBe(false)
  }, 60_000)
})

// Lock state that crosses from the startup copy of memory-core to the onboarding copy (#18340).
describe("facts/applied recovery across two bundled copies of memory-core", () => {
  test("#given the memory-write lock is held through the startup copy #when the onboarding copy reconciles #then it tries three times and keeps the batch for a later run", async () => {
    // given
    const { root, identity, repo } = await memory()
    const startup = await separateMemoryCore(root)
    const batchId = await halfWrittenBatch(identity, repo)
    const envelope = join(identity.paths.facts, "applied", batchId)
    const writer = startup.memoryWriterLockPath(identity.paths.locks)
    const attempts: number[] = []
    const reconcile = () =>
      reconcileAppliedFactsBatches({
        identity,
        async withWriterLock(operation, attempt) {
          attempts.push(attempt)
          return startup.withLock(writer, await startup.createLockRecord("memory-write"), operation)
        },
      })

    // when
    const pending = await startup.withLock(writer, await startup.createLockRecord("memory-write"), reconcile)

    // then
    expect(attempts).toEqual([1, 2, 3])
    expect(pending).toBe(true)
    expect(existsSync(join(envelope, "ledger.json"))).toBe(true)
    expect(await batchCommits(repo, batchId)).toBe(0)
    expect(await reconcile()).toBe(false)
    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(existsSync(envelope)).toBe(false)
  })

  // Windows cannot tell whether anything still uses the lock, so there it stays and the batch waits.
  const recovers = process.platform !== "win32"
  test(`#given a dead writer and a stranded git lock #when the startup copy takes the writer lock over and the onboarding copy reconciles #then ${recovers ? "the git lock is removed and the batch commits" : "the git lock stays and the batch waits"}`, async () => {
    // given
    const { root, identity, repo } = await memory()
    const startup = await separateMemoryCore(root)
    const batchId = await halfWrittenBatch(identity, repo)
    const envelope = join(identity.paths.facts, "applied", batchId)
    const writer = startup.memoryWriterLockPath(identity.paths.locks)
    const exited = Bun.spawn([process.execPath, "-e", ""])
    expect(await exited.exited).toBe(0)
    const dead = { ...(await startup.createLockRecord("memory-write")), pid: exited.pid, process_start: "unavailable" }
    await writeFile(writer, JSON.stringify(dead))
    const headLock = join(repo.dir, ".git", "HEAD.lock")
    await writeFile(headLock, "")

    // when
    const pending = await reconcileAppliedFactsBatches({
      identity,
      async withWriterLock(operation) {
        return startup.withLock(writer, await startup.createLockRecord("memory-write"), operation)
      },
    })

    // then
    expect(pending).toBe(!recovers)
    expect(existsSync(headLock)).toBe(!recovers)
    if (!recovers) {
      expect(existsSync(join(envelope, "ledger.json"))).toBe(true)
      expect(await batchCommits(repo, batchId)).toBe(0)
      return
    }
    expect(await batchCommits(repo, batchId)).toBe(1)
    expect(existsSync(envelope)).toBe(false)
    expect(await repo.status()).toBe("")
  })
})

import { describe, expect, test } from "bun:test"
import type { CreateAgentSessionOptions } from "@code-yeongyu/senpi"
import {
  acquireLock,
  createLockRecord,
  memoryWriterLockPath,
  proposalId,
  releaseLock,
  renderClaimReceipt,
  withLock,
  type FactsQueueEntry,
} from "@oh-my-opencode/memory-core"
import type { ChildSessionListener, CreateChildSession } from "@oh-my-opencode/senpi-task"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { launchFactsInProcess } from "./facts-in-process-launch"
import { FACTS_RECORD_TOOL_NAME } from "./facts-record-tool"
import { createMemoryFactsWiring } from "./facts-wiring"
import { createMemoryJournalWiring } from "./journal-wiring"
import { FactsExtractorRunner, fixture, onlyRunDir, registrySnapshot, runnerOptions } from "./facts-runner.test-support"
import { writeRunJsonAtomic } from "./worker/run-artifacts"

// #10488 / #10498 end to end through the real facts path: raw session entries (including a real image-only user message)
// go through the journal wiring and the facts wiring exactly as two settles do; only the SECOND queue entry (the one
// holding the user's reply) reaches the extractor, as it does once the first was consumed; the facts child records the
// decision through the real record_fact tool. Only the model's turn is scripted.

const MASKED_INPUT = "Save token=abcd1234efgh for later?"
const PROPOSAL = "Shall I delete plugin X?"
type RawMessage = { readonly role: "user" | "assistant"; readonly content: readonly Record<string, unknown>[] }
const text = (role: RawMessage["role"], value: string): RawMessage => ({
  role,
  content: [{ type: "text", text: value }],
})
const imageOnly: RawMessage = {
  role: "user",
  content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
}

const prompts: string[] = []

async function conversationFixture(now?: () => Date) {
  const { root, identity, queue } = await fixture()
  const conversation = "conv-consent"
  const journal = createMemoryJournalWiring({ identityPaths: identity.paths })
  const facts = createMemoryFactsWiring({
    identity: identity.id,
    identityPaths: identity.paths,
    factsEnabled: () => true,
    ...(now === undefined ? {} : { now }),
  })
  const branch: unknown[] = []
  let nextId = 1
  const settle = async (messages: readonly RawMessage[]): Promise<void> => {
    for (const message of messages) {
      const input = message.role === "user" ? { inputAttribution: "user", inputUnchanged: true } : {}
      branch.push({ type: "message", id: `e${nextId++}`, message, ...input })
    }
    await journal.reconcileSession({
      sessionManager: { getBranch: async () => branch, getSessionId: () => conversation },
    })
    await facts.enqueueSettled(conversation)
  }
  return { root, identity, queue, conversation, branch, settle, journal }
}

async function settleReply(
  after: readonly RawMessage[],
  options: { readonly now?: () => Date; readonly consume?: boolean },
) {
  const fx = await conversationFixture(options.now)
  await fx.settle([text("user", "Clean up the plugins."), text("assistant", PROPOSAL)])
  if (options.consume) await fx.queue.markConsumed(await fx.queue.listPending())
  await fx.settle([...after, text("assistant", "Done.")])
  return fx
}

async function recordedReceipt(
  after: readonly RawMessage[],
  quote: string,
  options: { readonly now?: () => Date } = {},
): Promise<unknown> {
  const { root, identity, queue, conversation } = await settleReply(after, options)
  const pending = (await queue.listPending()).filter((entry: FactsQueueEntry) => entry.conversationId === conversation)
  expect(pending).toHaveLength(2)
  // The reply entry is identified by carrying the lead (the proposal its first message answered):
  // listPending's order is filename-lexicographic, and its same-millisecond tiebreak (the end
  // message id hash) can put the reply entry before the proposal entry, so an index cannot
  // identify it (#15707).
  const replyEntries = pending.filter((entry: FactsQueueEntry) => entry.lead !== undefined)
  expect(replyEntries).toHaveLength(1)
  const replyEntry = replyEntries[0]
  if (replyEntry === undefined) throw new Error("no reply entry")
  return launchAndRead(
    {
      version: 1,
      identity: identity.id,
      today: "2026-10-19",
      entries: [replyEntry],
      knownPeople: [],
      primaryHuman: { slug: "human", aliases: [] },
    },
    quote,
    { root, identity, queue },
  )
}

function recordingSession(quote: string, afterRecord?: () => Promise<void>): CreateChildSession {
  return async (options: CreateAgentSessionOptions) => {
    const listeners = new Set<ChildSessionListener>()
    const recordFact = (options.customTools ?? []).find((tool) => tool.name === FACTS_RECORD_TOOL_NAME)
    if (options.customTools?.some((t) => t.name === "record_agreement"))
      throw Error("No agreement extractor in this fixture")
    const answer = recordFact ? undefined : '{"keep":[0]}'
    return {
      sessionId: "facts-child",
      prompt: async (text: string) => {
        prompts.push(text)
        if (recordFact) {
          await Reflect.apply(recordFact.execute, recordFact, [
            "fact-1",
            {
              scope: "project",
              text: "The user approved deleting plugin X.",
              date: "2026-10-19",
              source: "user",
              user_quote: quote,
            },
          ])
          await afterRecord?.()
        } else if (!JSON.parse(text).notes) throw Error("Expected note check")
        for (const listener of listeners)
          listener({
            type: "message_end",
            message: { role: "assistant", content: answer ? [{ type: "text", text: answer }] : [], stopReason: "stop" },
          })
      },
      steer: async () => "handled",
      followUp: async () => "handled",
      abort: async () => undefined,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      getLastAssistantText: () => answer,
      dispose: () => undefined,
    }
  }
}

async function launchAndRead(
  payload: Parameters<typeof launchFactsInProcess>[0]["payload"],
  quote: string,
  fx: Pick<Awaited<ReturnType<typeof fixture>>, "root" | "identity" | "queue">,
): Promise<unknown> {
  const { root, identity, queue } = fx
  const runId = "facts-consent"
  const runDir = join(root, runId)
  await mkdir(runDir)
  await writeRunJsonAtomic(join(runDir, "ledger.json"), { version: 1, runId, kind: "facts" })
  const options = runnerOptions(root, identity, queue, "empty", {
    createRunner: undefined,
    createSession: recordingSession(quote),
  })
  await launchFactsInProcess({
    runId,
    runDir,
    childWorkDir: identity.paths.childWork,
    transcripts: identity.paths.transcripts,
    payload,
    resolution: { kind: "resolved", category: "quick", model: "omo-mock/mock-1", fallbacks: [] },
    modelRegistry: registrySnapshot([{ id: "mock-1" }]),
    options,
    env: { HOME: root },
    configSources: [],
    batchId: "facts-consent-batch",
    queued: [],
    launchedAt: 0,
    deadlineMs: 10_000,
  })
  const [record] = (await readFile(join(runDir, "extraction.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((text) => JSON.parse(text) as { readonly receipt?: unknown })
  return record?.receipt
}

describe("facts consent end to end", () => {
  test.each(["refusal", "unreadable journal"])(
    "%s while waiting for the writer lock invalidates approval",
    async (mode) => {
      // given
      const { root, identity, queue, branch, settle, journal, conversation } = await settleReply([text("user", "ok")], {
        consume: true,
      })
      const lock = memoryWriterLockPath(identity.paths.locks)
      const holder = await createLockRecord("memory-write")
      await acquireLock(lock, holder)
      let retried = false
      const options = runnerOptions(root, identity, queue, "empty", {
        createRunner: undefined,
        createSession: recordingSession("ok"),
        env: { HOME: root },
        withWriterLock: async (operation) => withLock(lock, await createLockRecord("memory-write"), operation),
        retryDelay: async () => {
          const dir = await onlyRunDir(identity)
          expect(JSON.parse(await readFile(join(dir, "extraction.jsonl"), "utf8")).receipt.source).toBe("user")
          expect(JSON.parse(await readFile(join(dir, "ledger.json"), "utf8")).applyRecovery).toBeUndefined()
          if (mode === "refusal") {
            branch.splice(2)
            await settle([text("user", "no"), text("assistant", "Understood")])
          } else {
            const path = journal.journalFor(conversation).transcriptPath
            await rm(path)
            await mkdir(path)
          }
          await releaseLock(lock, holder)
          retried = true
        },
      })

      // when
      try {
        expect((await new FactsExtractorRunner(options).launchPending()).status).toBe("committed")
      } finally {
        if (!retried) await releaseLock(lock, holder)
      }

      // then
      expect(retried).toBe(true)
      expect(await queue.listPending()).toHaveLength(0)
      const note = await readFile(join(identity.paths.repo, "notes/facts/2026-10.md"), "utf8")
      expect(note).not.toContain(
        renderClaimReceipt({ source: "user", userQuote: "ok", approves: proposalId(PROPOSAL) }),
      )
      expect(note).toContain(renderClaimReceipt({ source: "agent", downgraded: true }))
    },
  )

  test.each(["plain", "rebuilt", "returned", "image error", "blank", "twice", "during", "missing", "unreadable"])(
    "approval requires one answer at launch and finalization: %s",
    async (mode) => {
      // given
      const pair = [text("user", "Review"), text("assistant", "Reviewed")]
      const history = mode === "rebuilt" ? [...pair, ...pair] : []
      const first = text("user", mode === "returned" ? "no" : "ok")
      const { root, identity, queue, conversation, branch, settle, journal } = await conversationFixture()
      await queue.markConsumed(await queue.listPending())
      await settle([...history, text("user", "Review"), text("assistant", PROPOSAL), first, text("assistant", "Done")])
      const path = journal.journalFor(conversation).transcriptPath
      const error = {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "unavailable",
      } as const
      const withdraw = async () => {
        branch.splice(2)
        await settle([imageOnly, error])
        expect((await journal.journalFor(conversation).readEntries()).at(-1)?.kind).toBe("error")
      }
      if (mode === "rebuilt") {
        journal.release(conversation)
        await rm(join(identity.paths.transcripts, conversation), { recursive: true })
        branch.splice(0, history.length)
        branch.splice(2)
        await settle([text("user", "no"), text("assistant", "Understood")])
        expect((await queue.listPending()).map((entry) => entry.entries.length).sort()).toEqual([4, 8])
      } else if (mode === "returned") {
        const refusal = branch.splice(2)
        await settle([text("user", "ok"), text("assistant", "Done")])
        branch.splice(2, 2, ...refusal)
        await settle([text("user", "continue"), text("assistant", "Done")])
      } else if (mode === "image error") await withdraw()
      else if (mode === "blank" || mode === "twice") {
        branch.splice(2)
        await settle([text("user", mode === "blank" ? "  " : "ok"), text("assistant", "Received")])
      } else if (mode === "missing" || mode === "unreadable") {
        await rm(path)
        if (mode === "unreadable") await mkdir(path)
      }

      // when
      let source: unknown
      const options = runnerOptions(root, identity, queue, "empty", {
        createRunner: undefined,
        createSession: recordingSession("ok", async () => {
          const file = join(await onlyRunDir(identity), "extraction.jsonl")
          source = JSON.parse(await readFile(file, "utf8")).receipt.source
          if (mode === "during") await withdraw()
        }),
        env: { HOME: root },
      })
      expect((await new FactsExtractorRunner(options).launchPending()).status).toBe("committed")

      // then
      expect(source).toBe(mode === "plain" || mode === "during" ? "user" : "agent")
      const note = await readFile(join(identity.paths.repo, "notes/facts/2026-10.md"), "utf8")
      expect(note).toContain(
        renderClaimReceipt(
          mode === "plain"
            ? { source: "user", userQuote: "ok", approves: proposalId(PROPOSAL) }
            : { source: "agent", downgraded: true },
        ),
      )
    },
  )

  test.each(["direct", "restart", "legacy", "wrong session", "wrong reply", "damaged", "invalid lead", "masked"])(
    "proposal followed by ok through %s finalization",
    async (mode) => {
      // given
      prompts.length = 0
      const reply = text("user", "ok")
      const after = mode === "masked" ? [text("assistant", MASKED_INPUT), reply] : [reply]
      const { root, identity, queue } = await settleReply(after, { consume: true })
      expect(await queue.listPending()).toHaveLength(1)
      const options = runnerOptions(root, identity, queue, "empty", {
        createRunner: undefined,
        createSession: recordingSession("ok"),
        resolveModelRegistry: () => registrySnapshot(),
        env: { HOME: root },
      })

      // when
      if (mode === "direct") {
        expect((await new FactsExtractorRunner(options).launchPending()).status).toBe("committed")
      } else {
        const interrupted = new FactsExtractorRunner({
          ...options,
          withWriterLock: async () => {
            throw Object.assign(new Error("interrupted before apply"), { waiting: true })
          },
        })
        await expect(interrupted.launchPending()).rejects.toThrow("interrupted before apply")
        const dir = await onlyRunDir(identity)
        expect(await readFile(join(dir, "facts-payload.json"), "utf8")).not.toContain(PROPOSAL)
        expect(JSON.parse(await readFile(join(dir, "extraction.jsonl"), "utf8")).receipt.source).toBe("user")
        const path = join(dir, "facts-leads.json")
        if (mode === "legacy") await rm(path)
        if (mode === "damaged") await writeFile(path, "[{")
        if (mode === "wrong session" || mode === "wrong reply" || mode === "invalid lead") {
          const [record] = JSON.parse(await readFile(path, "utf8"))
          if (mode === "invalid lead") record.lead.captured_at = null
          else record[mode === "wrong session" ? "sessionId" : "replyId"] = "other"
          await writeRunJsonAtomic(path, [record])
        }
        await new FactsExtractorRunner(options).reconcilePending()
      }

      // then
      expect(await Bun.file(join(await onlyRunDir(identity), "facts-leads.json")).exists()).toBe(false)
      expect(prompts).toHaveLength(2)
      expect(prompts.join(" ")).not.toContain(PROPOSAL)
      expect(prompts.join(" ")).not.toContain(MASKED_INPUT)
      expect(await queue.listPending()).toHaveLength(0)
      const note = await readFile(join(identity.paths.repo, "notes/facts/2026-10.md"), "utf8")
      const approved = mode === "direct" || mode === "restart" || mode === "masked"
      const approves = proposalId(mode === "masked" ? "Save *** for later?" : PROPOSAL)
      expect(note).toContain(
        renderClaimReceipt(
          approved ? { source: "user", userQuote: "ok", approves } : { source: "agent", downgraded: true },
        ),
      )
    },
  )

  test("#given a deletion proposal #when the user replies 'yes delete it' in the next turn #then the recorded fact carries a user receipt naming that proposal", async () => {
    expect(await recordedReceipt([text("user", "yes delete it")], "yes delete it")).toEqual({
      source: "user",
      userQuote: "yes delete it",
      approves: proposalId(PROPOSAL),
    })
  }, 30_000)

  test("#given a queue entry with a lead #when the facts child is prompted #then the lead never reaches the model", async () => {
    prompts.length = 0
    await recordedReceipt([text("user", "yes delete it")], "yes delete it")
    expect(prompts.length).toBeGreaterThan(0)
    expect(prompts.join("\n")).not.toContain('"lead"')
  }, 30_000)

  test("#given both settles enqueued in one clock tick #when the reply entry's queue file sorts first #then the receipt still comes from the reply entry", async () => {
    // A frozen enqueue clock makes both queue files share a timestamp, so the filename order is
    // decided by the end message id hash: the reply entry (e4) hashes below the proposal entry
    // (e2) and lands in listPending()[0] - the flipped order that used to select the wrong entry.
    expect(
      await recordedReceipt([text("user", "yes delete it")], "yes delete it", {
        now: () => new Date("2026-10-19T00:00:00.000Z"),
      }),
    ).toEqual({
      source: "user",
      userQuote: "yes delete it",
      approves: proposalId(PROPOSAL),
    })
  })

  test("#given a plain-text payload (onboarding session digests) #when the facts child records a user claim #then it is stored as an agent suggestion", async () => {
    const fx = await fixture()
    expect(
      await launchAndRead("Session digest: the user said yes delete it after the plugin review.", "yes delete it", fx),
    ).toEqual({ source: "agent", downgraded: true })
  }, 30_000)

  test("#given a deletion proposal #when the user replies 'maybe' #then the fact is stored as an agent suggestion and the user must confirm", async () => {
    expect(await recordedReceipt([text("user", "maybe")], "maybe")).toEqual({ source: "agent", downgraded: true })
  }, 30_000)

  test("#given a deletion proposal #when an image-only message comes before the 'yes' #then the 'yes' no longer answers the proposal", async () => {
    expect(await recordedReceipt([imageOnly, text("user", "yes")], "yes")).toEqual({
      source: "agent",
      downgraded: true,
    })
  }, 30_000)
})

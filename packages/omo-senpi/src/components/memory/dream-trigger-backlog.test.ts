import { describe, expect, test } from "bun:test"
import { appendFile, mkdir, readFile, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { REFLECTION_STATE_SCHEMA_VERSION, type TranscriptEntry } from "@oh-my-opencode/memory-core"

import type { DreamSelectionRuntimeModule } from "./commands/runtime-loader"
import * as selector from "./dream-selector"
import { fireDream } from "./dream-trigger-fire"
import type { DreamTriggerSession } from "./dream-trigger"
import { CONVERSATION, NOW_MS, fixture, triggerSettings } from "./dream-trigger.test-support"

const ABOVE_VOLUME_FLOOR_TEXT = "plum ".repeat(1900)
const MINUTE_MS = 60_000

function transcriptEntry(
  conversationId: string,
  index: number,
  text: string,
  capturedAt = new Date(NOW_MS).toISOString(),
): TranscriptEntry {
  return {
    kind: "user",
    text,
    captured_at: capturedAt,
    source_line_id: `${conversationId}:line:${index}`,
    source_message_id: `${conversationId}:message:${index}`,
  }
}

function journalState(reflectedThroughMessageId: string | undefined, reflectedThroughByteOffset?: number): string {
  return `${JSON.stringify({
    schema_version: REFLECTION_STATE_SCHEMA_VERSION,
    total_completed_steps: 0,
    reflected_completed_steps: 0,
    steps_since_last_successful_reflection: 0,
    ...(reflectedThroughMessageId === undefined ? {} : { reflected_through_message_id: reflectedThroughMessageId }),
    ...(reflectedThroughByteOffset === undefined ? {} : { reflected_through_byte_offset: reflectedThroughByteOffset }),
  })}\n`
}

async function writeBacklogJournal(
  transcriptsDir: string,
  conversationId: string,
  input: {
    readonly text: string
    readonly mtimeMs: number
    readonly reflected: boolean
    readonly capturedAt?: string
  },
): Promise<void> {
  const journalDir = join(transcriptsDir, conversationId)
  await mkdir(journalDir, { recursive: true })
  const entry = transcriptEntry(conversationId, 0, input.text, input.capturedAt)
  const line = `${JSON.stringify(entry)}\n`
  await writeFile(join(journalDir, "transcript.jsonl"), line)
  await writeFile(
    join(journalDir, "state.json"),
    input.reflected ? journalState(entry.source_message_id, Buffer.byteLength(line, "utf8")) : journalState(undefined),
  )
  const stamp = new Date(input.mtimeMs)
  await utimes(join(journalDir, "transcript.jsonl"), stamp, stamp)
}

async function recentExhaustedJournals(transcriptsDir: string, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await writeBacklogJournal(transcriptsDir, `conversation-${String(index).padStart(2, "0")}`, {
      text: "done",
      mtimeMs: NOW_MS - index * MINUTE_MS,
      reflected: true,
    })
  }
}

describe("dream automatic backlog fallback", () => {
  test("#given one pending journal behind twenty exhausted journals #when idle fires #then the pending journal is reserved", async () => {
    // given
    const f = await fixture({ conversationText: null })
    await writeBacklogJournal(f.identity.paths.transcripts, "conversation-old", {
      text: ABOVE_VOLUME_FLOOR_TEXT,
      mtimeMs: NOW_MS - 21 * MINUTE_MS,
      reflected: false,
    })
    await recentExhaustedJournals(f.identity.paths.transcripts, 20)

    // when
    await f.pi.dispatch("agent_settled", { type: "agent_settled" }, f.eventCtx)
    f.scheduler.latest().fire()
    await f.wiring.whenIdle()

    // then
    expect(f.launches).toHaveLength(1)
    expect(f.launches[0]?.request.origin).toBe("idle")
    expect(f.launches[0]?.request.conversationIds).toEqual(["conversation-old"])
    expect(f.launches[0]?.request.snapshots).toHaveLength(1)
    expect((await f.store.readState()).active?.request.conversationIds).toEqual(["conversation-old"])
  })

  test("#given a recent pending journal #when idle fires #then ordinary selection reserves it without the fallback", async () => {
    // given
    const f = await fixture({ conversationText: null })
    await writeBacklogJournal(f.identity.paths.transcripts, "conversation-recent", {
      text: ABOVE_VOLUME_FLOOR_TEXT,
      mtimeMs: NOW_MS,
      reflected: false,
    })
    await recentExhaustedJournals(f.identity.paths.transcripts, 3)

    // when
    await f.pi.dispatch("agent_settled", { type: "agent_settled" }, f.eventCtx)
    f.scheduler.latest().fire()
    await f.wiring.whenIdle()

    // then
    expect(f.launches).toHaveLength(1)
    expect(f.launches[0]?.request.conversationIds).toEqual(["conversation-recent"])
  })

  test("#given selected journals whose snapshots all vanish #when idle fires #then the older backlog is still reserved", async () => {
    // given
    const f = await fixture({ conversationText: null })
    await writeBacklogJournal(f.identity.paths.transcripts, "conversation-old", {
      text: ABOVE_VOLUME_FLOOR_TEXT,
      mtimeMs: NOW_MS - 60 * MINUTE_MS,
      reflected: false,
    })
    await recentExhaustedJournals(f.identity.paths.transcripts, 18)
    for (const [index, conversationId] of ["conversation-a", "conversation-b"].entries()) {
      await writeBacklogJournal(f.identity.paths.transcripts, conversationId, {
        text: ABOVE_VOLUME_FLOOR_TEXT,
        mtimeMs: NOW_MS - (18 + index) * MINUTE_MS,
        reflected: false,
      })
    }
    const vanished = new Set(["conversation-a", "conversation-b"])
    const attempted: string[] = []
    const session: DreamTriggerSession = {
      ...f.session,
      getJournal: async (conversationId) => {
        attempted.push(conversationId)
        const journal = await f.session.getJournal(conversationId)
        return vanished.has(conversationId) ? { captureReflectionSnapshot: async () => null } : journal
      },
    }

    // when
    const outcome = await fireDream({
      session,
      origin: "idle",
      // #16733 removes exhausted journals before the cap. Limit the first
      // reservation to the two tied candidates that disappear at capture.
      settings: triggerSettings({ autoSelectMax: 2 }),
      request: {},
      now: () => NOW_MS,
      warnLaunchFailure: () => {},
    })

    // then
    expect(outcome.fired).toBe(true)
    expect(attempted).toEqual(["conversation-a", "conversation-b", "conversation-old"])
    expect(f.launches).toHaveLength(1)
    expect(f.launches[0]?.request.conversationIds).toEqual(["conversation-old"])
  })

  test("#given an old incomplete journal and a complete old journal #when idle fires #then the complete backlog is reserved and the torn cursor stays untouched", async () => {
    // given
    const f = await fixture({ conversationText: null })
    const tornDir = join(f.identity.paths.transcripts, "conversation-torn")
    await mkdir(tornDir, { recursive: true })
    const reflected = transcriptEntry("conversation-torn", 0, "already reflected")
    const pending = transcriptEntry("conversation-torn", 1, ABOVE_VOLUME_FLOOR_TEXT)
    const tornPath = join(tornDir, "transcript.jsonl")
    await writeFile(
      tornPath,
      `${JSON.stringify(reflected)}\n${JSON.stringify(pending)}\n{"kind":"assistant","text":"torn`,
    )
    await writeFile(join(tornDir, "state.json"), journalState(reflected.source_message_id))
    const tornStamp = new Date(NOW_MS - 45 * 24 * 60 * MINUTE_MS)
    await utimes(tornPath, tornStamp, tornStamp)
    const tornStateBefore = await readFile(join(tornDir, "state.json"))
    const tornTranscriptBefore = await readFile(tornPath)
    await writeBacklogJournal(f.identity.paths.transcripts, "conversation-complete", {
      text: ABOVE_VOLUME_FLOOR_TEXT,
      mtimeMs: NOW_MS - 30 * 24 * 60 * MINUTE_MS,
      reflected: false,
    })
    await recentExhaustedJournals(f.identity.paths.transcripts, 20)

    // when
    await f.pi.dispatch("agent_settled", { type: "agent_settled" }, f.eventCtx)
    f.scheduler.latest().fire()
    await f.wiring.whenIdle()

    // then
    expect(f.launches).toHaveLength(1)
    expect(f.launches[0]?.request.conversationIds).toEqual(["conversation-complete"])
    expect(await readFile(join(tornDir, "state.json"))).toEqual(tornStateBefore)
    expect(await readFile(tornPath)).toEqual(tornTranscriptBefore)
  })

  test("#given only an incomplete old journal #when idle fires #then no content is reserved and the torn cursor is not rewritten", async () => {
    // given
    const f = await fixture({ conversationText: null })
    const journalDir = join(f.identity.paths.transcripts, "conversation-torn")
    await mkdir(journalDir, { recursive: true })
    const reflected = transcriptEntry("conversation-torn", 0, "already reflected")
    const pending = transcriptEntry("conversation-torn", 1, ABOVE_VOLUME_FLOOR_TEXT)
    const transcriptPath = join(journalDir, "transcript.jsonl")
    await writeFile(
      transcriptPath,
      `${JSON.stringify(reflected)}\n${JSON.stringify(pending)}\n{"kind":"assistant","text":"torn`,
    )
    await writeFile(join(journalDir, "state.json"), journalState(reflected.source_message_id))
    const stamp = new Date(NOW_MS - 45 * 24 * 60 * MINUTE_MS)
    await utimes(transcriptPath, stamp, stamp)
    const stateBefore = await readFile(join(journalDir, "state.json"))
    await recentExhaustedJournals(f.identity.paths.transcripts, 20)

    // when
    await f.pi.dispatch("agent_settled", { type: "agent_settled" }, f.eventCtx)
    f.scheduler.latest().fire()
    await f.wiring.whenIdle()

    // then
    expect(f.launches).toHaveLength(0)
    expect(f.warnings).toEqual([])
    expect(await f.store.readState()).toEqual({})
    expect(await readFile(join(journalDir, "state.json"))).toEqual(stateBefore)
  })

  test("#given a split write that later completes #when idle fires again #then the completed tail is reserved", async () => {
    // given
    const f = await fixture({ conversationText: null })
    const journalDir = join(f.identity.paths.transcripts, "conversation-split")
    await mkdir(journalDir, { recursive: true })
    const reflected = transcriptEntry("conversation-split", 0, "already reflected")
    const pending = transcriptEntry("conversation-split", 1, ABOVE_VOLUME_FLOOR_TEXT)
    const completed = transcriptEntry("conversation-split", 2, "completed tail")
    const completedJson = JSON.stringify(completed)
    const splitAt = Math.floor(completedJson.length / 2)
    const transcriptPath = join(journalDir, "transcript.jsonl")
    await writeFile(
      transcriptPath,
      `${JSON.stringify(reflected)}\n${JSON.stringify(pending)}\n${completedJson.slice(0, splitAt)}`,
    )
    await writeFile(join(journalDir, "state.json"), journalState(reflected.source_message_id))
    const stamp = new Date(NOW_MS - 45 * 24 * 60 * MINUTE_MS)
    await utimes(transcriptPath, stamp, stamp)
    await recentExhaustedJournals(f.identity.paths.transcripts, 20)

    // when
    await f.pi.dispatch("agent_settled", { type: "agent_settled" }, f.eventCtx)
    f.scheduler.latest().fire()
    await f.wiring.whenIdle()
    const beforeCompletion = f.launches.length
    await appendFile(transcriptPath, `${completedJson.slice(splitAt)}\n`, "utf8")
    await f.pi.dispatch("agent_settled", { type: "agent_settled" }, f.eventCtx)
    f.scheduler.latest().fire()
    await f.wiring.whenIdle()

    // then
    expect(beforeCompletion).toBe(0)
    expect(f.launches).toHaveLength(1)
    expect(f.launches[0]?.request.conversationIds).toEqual(["conversation-split"])
    expect(f.launches[0]?.request.snapshots[0]?.snapshot?.entries.map((entry) => entry.source_message_id)).toEqual([
      pending.source_message_id,
      completed.source_message_id,
    ])
  })

  test("#given a successful recent selection #when idle fires #then the fallback selection is never consulted", async () => {
    // given
    const f = await fixture()
    let fallbackCalls = 0
    const selection: DreamSelectionRuntimeModule = {
      computeUnreflectedVolumeFast: selector.computeUnreflectedVolumeFast,
      isIncompleteJournal: selector.isIncompleteJournal,
      loadConversations: selector.loadConversations,
      scanUnreflectedHints: selector.scanUnreflectedHints,
      selectLoadedConversations: selector.selectLoadedConversations,
      selectUnreflectedFallbackConversations: async (options, hints, exclude, mode) => {
        fallbackCalls += 1
        return selector.selectUnreflectedFallbackConversations(options, hints, exclude, mode)
      },
    }

    // when
    const outcome = await fireDream({
      session: f.session,
      origin: "idle",
      settings: triggerSettings(),
      request: {},
      now: () => NOW_MS,
      warnLaunchFailure: () => {},
      loadSelection: async () => selection,
    })

    // then
    expect(outcome.fired).toBe(true)
    expect(fallbackCalls).toBe(0)
    expect(f.launches[0]?.request.conversationIds).toEqual([CONVERSATION])
  })

  test("#given a stale cursor beyond the transcript size #when idle fires #then the journal is not treated as exhausted", async () => {
    // given
    const f = await fixture({ conversationText: null })
    const journalDir = join(f.identity.paths.transcripts, "conversation-stale")
    await mkdir(journalDir, { recursive: true })
    const pending = transcriptEntry("conversation-stale", 0, ABOVE_VOLUME_FLOOR_TEXT)
    await writeFile(join(journalDir, "transcript.jsonl"), `${JSON.stringify(pending)}\n`)
    await writeFile(join(journalDir, "state.json"), journalState("conversation-stale:message:missing", 10_000_000))

    // when
    await f.pi.dispatch("agent_settled", { type: "agent_settled" }, f.eventCtx)
    f.scheduler.latest().fire()
    await f.wiring.whenIdle()

    // then
    expect(f.launches).toHaveLength(1)
    expect(f.launches[0]?.request.conversationIds).toEqual(["conversation-stale"])
  })

  test("#given only a far older pending journal #when a manual dream has no explicit ids #then existing manual selection is unchanged", async () => {
    // given
    const f = await fixture({ conversationText: null })
    await writeBacklogJournal(f.identity.paths.transcripts, "conversation-old", {
      text: ABOVE_VOLUME_FLOOR_TEXT,
      mtimeMs: NOW_MS - 21 * MINUTE_MS,
      reflected: false,
    })
    await recentExhaustedJournals(f.identity.paths.transcripts, 20)

    // when
    const outcome = await f.wiring.requestManualDream()

    // then
    // The shared prefilter in #16733 already makes this journal eligible on
    // the first pass, without an automatic-only fallback.
    expect(outcome.fired).toBe(true)
    expect(f.launches).toHaveLength(1)
    expect(f.launches[0]?.request.conversationIds).toEqual(["conversation-old"])
  })

  test("#given a cancelled automatic fire #when the fallback selection returns #then no snapshot or reservation follows", async () => {
    // given
    const f = await fixture({ conversationText: null })
    await writeBacklogJournal(f.identity.paths.transcripts, "conversation-recent", {
      text: ABOVE_VOLUME_FLOOR_TEXT,
      mtimeMs: NOW_MS,
      reflected: false,
    })
    await writeBacklogJournal(f.identity.paths.transcripts, "conversation-old", {
      text: ABOVE_VOLUME_FLOOR_TEXT,
      mtimeMs: NOW_MS - 60 * MINUTE_MS,
      capturedAt: new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
      reflected: false,
    })
    const controller = new AbortController()
    let fallbackCalls = 0
    const session: DreamTriggerSession = {
      ...f.session,
      getJournal: async (conversationId) => {
        const journal = await f.session.getJournal(conversationId)
        return conversationId === "conversation-recent" ? { captureReflectionSnapshot: async () => null } : journal
      },
    }
    const selection: DreamSelectionRuntimeModule = {
      computeUnreflectedVolumeFast: selector.computeUnreflectedVolumeFast,
      isIncompleteJournal: selector.isIncompleteJournal,
      loadConversations: selector.loadConversations,
      scanUnreflectedHints: selector.scanUnreflectedHints,
      selectLoadedConversations: selector.selectLoadedConversations,
      selectUnreflectedFallbackConversations: async (options, hints, exclude, mode) => {
        fallbackCalls += 1
        const result = await selector.selectUnreflectedFallbackConversations(options, hints, exclude, mode)
        controller.abort()
        return result
      },
    }

    // when
    const outcome = await fireDream({
      session,
      origin: "idle",
      settings: triggerSettings({ autoSelectMax: 1 }),
      request: { signal: controller.signal },
      now: () => NOW_MS,
      warnLaunchFailure: () => {},
      loadSelection: async () => selection,
    })

    // then
    expect(outcome).toEqual({ fired: false, rejection: "aborted" })
    expect(fallbackCalls).toBe(1)
    expect(f.launches).toHaveLength(0)
    expect(await f.store.readState()).toEqual({})
  })
})

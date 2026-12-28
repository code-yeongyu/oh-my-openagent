import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { OmoTaskSettings } from "@oh-my-opencode/omo-config-core"
import { resolveStateDir, type ListedTask, type TaskRecord } from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createResumptionChannelEmitter } from "./resumption-channel-emitter"

const SESSION_ID = "parent-session"
const MINUTE = 60_000
const START = Date.parse("2026-12-27T00:00:00.000Z")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Published = {
  readonly activeCount: number
  readonly stalled: readonly { readonly id: string; readonly reason: string }[]
  readonly silent: readonly { readonly id: string; readonly description: string; readonly sinceMs: number }[]
}

function child(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    task_id: "st_00000001",
    name: "child",
    task_summary: "Run the suite",
    description: "Run the suite",
    parent_session_id: SESSION_ID,
    root_session_id: SESSION_ID,
    depth: 1,
    execution_mode: "in-process",
    model: "omo-mock/mock-1",
    status: "running",
    residency_state: "resident",
    created_at: new Date(START).toISOString(),
    updated_at: new Date(START).toISOString(),
    notification: { run_epoch: 0, notified_epoch: -1 },
    notify_on_terminal: true,
    ...overrides,
  }
}

/** The real emitter over a real state directory, on a clock the test moves. */
function harness(records: TaskRecord[]) {
  const project = mkdtempSync(join(tmpdir(), "omo-channel-liveness-"))
  roots.push(project)
  const stateDir = { project_dir: project }
  const logs = join(resolveStateDir(stateDir), "logs")
  mkdirSync(logs, { recursive: true })
  let now = START
  let timer: { readonly at: number; readonly run: () => void } | undefined
  const published: Published[] = []
  const pi = new FakeExtensionAPI()
  pi.events = { emit: (_name, data) => published.push(data as Published), on: () => () => {} }
  const emitter = createResumptionChannelEmitter({
    pi,
    manager: {
      list: (): readonly ListedTask[] => records.map((record) => ({ record })),
      wasBackground: () => true,
    },
    sessionId: () => SESSION_ID,
    stateDir,
    settings: {} as OmoTaskSettings,
    isOwnedTeamMember: async () => false,
    clock: {
      now: () => now,
      after: (delayMs, run) => {
        timer = { at: now + delayMs, run }
        return () => {
          timer = undefined
        }
      },
    },
  })
  return {
    emitter,
    records,
    published,
    /** The child writes a line to its transcript log now. */
    speak(taskId: string): void {
      const path = join(logs, `${taskId}.jsonl`)
      writeFileSync(path, "{}\n")
      utimesSync(path, now / 1000, now / 1000)
    },
    async advance(byMs: number): Promise<void> {
      const end = now + byMs
      while (timer !== undefined && timer.at <= end) {
        const due = timer
        timer = undefined
        now = due.at
        due.run()
        await emitter.emitIfChanged()
      }
      now = end
    },
  }
}

describe("what the task channels tell a waiting parent", () => {
  it("#given a child whose resumed turn ended on an abort #when the state is published #then it counts but is named as stalled", async () => {
    const h = harness([child()])
    await h.emitter.emitSessionStart()
    h.records[0] = child({ awaiting_input: { reason: "resumed_turn_aborted", since: new Date(START).toISOString() } })
    await h.emitter.emitIfChanged()

    expect(h.published.map(({ activeCount, stalled }) => [activeCount, stalled.map((item) => item.id)])).toEqual([
      [1, []],
      [1, ["st_00000001"]],
    ])
    h.records[0] = child()
    await h.emitter.emitIfChanged()
    expect(h.published).toHaveLength(3)
    expect(h.published.at(-1)).toMatchObject({ stalled: [], silent: [] })
  })

  it("#given a live child that is neither stalled nor silent #when the session starts #then both lists are present and empty", async () => {
    const h = harness([child()])
    await h.emitter.emitSessionStart()

    expect(h.published).toHaveLength(1)
    expect(h.published[0]).toMatchObject({ activeCount: 1, stalled: [], silent: [] })
    expect(Object.hasOwn(h.published[0] ?? {}, "stalled")).toBe(true)
    expect(Object.hasOwn(h.published[0] ?? {}, "silent")).toBe(true)
  })

  it("#given a child in a test run of one hour #when nothing is written meanwhile #then nothing is published", async () => {
    const h = harness([child()])
    h.speak("st_00000001")
    await h.emitter.emitSessionStart()
    await h.advance(60 * MINUTE)
    h.speak("st_00000001")
    await h.advance(100 * MINUTE)

    expect(h.published).toHaveLength(1)
  })

  it("#given a child that writes nothing for two hours #when the time is over #then it is named once with its last activity", async () => {
    const h = harness([child()])
    await h.emitter.emitSessionStart()
    await h.advance(10 * MINUTE)
    h.speak("st_00000001")
    await h.advance(8 * 60 * MINUTE)

    expect(h.published.slice(1).map(({ activeCount, silent }) => [activeCount, silent])).toEqual([
      [1, [{ id: "st_00000001", description: "Run the suite", sinceMs: START + 10 * MINUTE }]],
    ])
  })

  it("#given a silent child #when it writes again and falls silent again #then it is named again", async () => {
    const h = harness([child()])
    await h.emitter.emitSessionStart()
    await h.advance(3 * 60 * MINUTE)
    h.speak("st_00000001")
    await h.advance(6 * 60 * MINUTE)

    const named = h.published.flatMap(({ silent }) => silent.map((item) => item.sinceMs))
    expect([...new Set(named)]).toEqual([START, START + 180 * MINUTE])
  })

  it("#given a session that ends #when time passes #then nothing is published any more", async () => {
    const h = harness([child()])
    await h.emitter.emitSessionStart()
    await h.emitter.emitShutdown()
    await h.advance(24 * 60 * MINUTE)

    expect(h.published.map((state) => state.activeCount)).toEqual([1, 0])
  })
})

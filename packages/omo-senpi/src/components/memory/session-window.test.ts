import { onTestFinished, describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SessionManager } from "../../senpi-test-runtime"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { registerKibitzerHooks } from "./kibitzer/hooks"
import { newestAssistant } from "./recall-session-read.test-support"
import { excludedPathsByWindowScan } from "./recall-transcript-mentions"
import { readSessionWindow, sessionBranchReader, sessionWindowOf, type SessionWindow } from "./session-window"
import { assistantMessage, toolResultMessage, userMessage } from "./session-window.test-support"

async function tempSession(prefix: string): Promise<{ readonly root: string; readonly manager: SessionManager }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const manager = SessionManager.create(root, join(root, "sessions"))
  onTestFinished(() => manager.dispose())
  return { root, manager }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hookApi(onForget: () => void): FakeExtensionAPI {
  const pi = new FakeExtensionAPI()
  registerKibitzerHooks(pi, {
    env: {},
    sink: {
      onPrompt: async () => {},
      onToolCall: async () => {},
      onToolResult: async () => {},
      onSettled: async () => {},
    },
    delivery: {
      onToolResult: async () => {},
      markRunning: () => {},
      markSettled: () => {},
      markToolStarted: () => {},
      markToolFinished: () => {},
      markTurnEnded: () => {},
    },
    resolveContext: () => undefined,
    resolveSessionId: (eventCtx) => {
      if (!isRecord(eventCtx) || !isRecord(eventCtx.sessionManager)) return undefined
      const getSessionId = eventCtx.sessionManager.getSessionId
      return typeof getSessionId === "function"
        ? String(Reflect.apply(getSessionId, eventCtx.sessionManager, []))
        : undefined
    },
  })
  void onForget
  return pi
}

describe("session window bounds", () => {
  test("#given a resumed 230-entry session #when the watcher reads it and the materialized branch is dropped #then the window holds only bounded fields and entries older than its mention window are collectable", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "omo-session-window-gc-")))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "session-window-retention.fixture.ts"), root], {
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    })
    onTestFinished(async () => {
      child.kill()
      await child.exited
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    const { window, branchLength, ids, checked, alive } = JSON.parse(stdout) as {
      readonly window: SessionWindow
      readonly branchLength: number
      readonly ids: readonly string[]
      readonly checked: number
      readonly alive: readonly string[]
    }

    expect(branchLength).toBe(230)
    expect(Object.keys(window).sort()).toEqual([
      "cursor",
      "id",
      "judgeTranscript",
      "mentionWindow",
      "newestAssistant",
      "userTexts",
    ])
    expect("entries" in window).toBe(false)
    expect(window.cursor).toBe(230)
    expect(window.mentionWindow).toHaveLength(200)
    expect(window.userTexts.length).toBeLessThanOrEqual(6)
    expect(window.judgeTranscript.length).toBeLessThanOrEqual(6)
    const keptIds = new Set(
      window.mentionWindow
        .map((entry) => (isRecord(entry) && typeof entry.id === "string" ? entry.id : ""))
        .filter((id) => id.length > 0),
    )
    expect(keptIds.has(ids[0] ?? "")).toBe(false)
    expect(keptIds.has(ids[30] ?? "")).toBe(true)
    expect(JSON.stringify(sessionWindowOf(window.id, []).mentionWindow)).toBe("[]")

    expect({ checked, alive }).toEqual({ checked: 30, alive: [] })
  })

  test("#given a read overtaken by an append #when the held entry reads resolve #then the answer is the present branch and a later read adds only the new entries", async () => {
    const { manager } = await tempSession("omo-session-window-overtaken-")
    manager.appendMessage(userMessage("first question"))
    manager.appendMessage(assistantMessage("first answer"))
    let hold: { readonly id: string; readonly gate: Promise<void>; readonly seen: () => void } | undefined
    const proxy = new Proxy(manager, {
      get(target, property) {
        if (property === "getEntry") {
          return async (...args: unknown[]) => {
            const current = hold
            if (current !== undefined && args[0] === current.id) {
              current.seen()
              await current.gate
            }
            return (target.getEntry as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          }
        }
        const value: unknown = Reflect.get(target, property, target)
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value
      },
    })
    const ctx = { sessionManager: proxy }
    expect(await readSessionWindow(ctx)).toBeDefined()

    const heldId = manager.appendMessage(assistantMessage("held append"))
    const entered = Promise.withResolvers<undefined>()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    hold = { id: heldId, gate, seen: () => entered.resolve(undefined) }
    const pending = readSessionWindow(ctx)
    await entered.promise
    manager.appendMessage(toolResultMessage("call-1", "late append"))
    release()
    const window = await pending
    hold = undefined
    if (window === undefined) throw new Error("expected a session window")
    const full = await manager.getBranch()
    expect(window).toEqual(sessionWindowOf(window.id, full))
    expect(window.cursor).toBe(full.length)
    expect(window.newestAssistant).toEqual(newestAssistant(full))
  })

  test("#given a reloaded session whose earlier entry changed at the same branch position #when session_start and session_tree dispatch #then the watcher starts over and sees the edited entry", async () => {
    const { manager } = await tempSession("omo-session-window-forget-")
    manager.appendMessage(userMessage("first question"))
    manager.appendMessage(assistantMessage("answer"))
    const ctx = { sessionManager: manager }
    expect(await readSessionWindow(ctx)).toBeDefined()
    const pi = hookApi(() => {})

    for (const event of ["session_tree", "session_start"] as const) {
      const file = manager.getSessionFile()
      if (file === undefined) throw new Error("expected a persisted session file")
      const lines = readFileSync(file, "utf8").trimEnd().split("\n")
      const parsed: unknown = JSON.parse(lines[1] ?? "")
      if (!isRecord(parsed) || !isRecord(parsed.message) || !Array.isArray(parsed.message.content)) {
        throw new Error("expected an editable entry")
      }
      const block = parsed.message.content.find((entry) => isRecord(entry) && entry.type === "text")
      if (!isRecord(block)) throw new Error("expected a text block")
      block.text = `edited before ${event}`
      lines[1] = JSON.stringify(parsed)
      writeFileSync(file, `${lines.join("\n")}\n`)
      manager.reloadFromDisk()

      await pi.dispatch(event, { type: event }, ctx)
      const window = await readSessionWindow(ctx)
      if (window === undefined) throw new Error("expected a session window")
      const full = await manager.getBranch()
      expect(window).toEqual(sessionWindowOf(window.id, full))
      expect(window.userTexts).toEqual([`edited before ${event}`])
    }
  })

  test("#given a live hook ctx #when its branch reader is called after appends #then it reads the present branch on demand", async () => {
    const { manager } = await tempSession("omo-session-window-reader-")
    manager.appendMessage(userMessage("one"))
    const reader = sessionBranchReader({ sessionManager: manager })
    if (reader === undefined) throw new Error("expected a branch reader")
    expect(await reader()).toHaveLength(1)
    manager.appendMessage(assistantMessage("two"))
    const entries = await reader()
    expect(entries).toHaveLength(2)
  })

  test("#given a forked session at the same leaf and count after a compaction #when the watcher reads #then it starts over from the restored branch", async () => {
    const { manager } = await tempSession("omo-session-window-fork-")
    manager.appendMessage(userMessage("u0"))
    manager.appendMessage(assistantMessage("a0"))
    const kept = manager.appendMessage(userMessage("u1"))
    manager.appendMessage(assistantMessage("a1"))
    manager.appendCompaction("summary", kept, 1000)
    const leaf = manager.appendMessage(assistantMessage("after"))
    const ctx = { sessionManager: manager }
    expect(await readSessionWindow(ctx)).toBeDefined()
    const before = await manager.getBranch()
    await manager.createBranchedSession(leaf)
    expect(manager.getLeafId()).toBe(leaf)
    const window = await readSessionWindow(ctx)
    if (window === undefined) throw new Error("expected a session window")
    const full = await manager.getBranch()
    expect(full.length).toBeGreaterThan(before.length)
    expect(window).toEqual(sessionWindowOf(window.id, full))
  })

  test("#given a full branch #when the pure window is built #then it keeps only the newest bounded facts", () => {
    const entries = Array.from({ length: 240 }, (_, index) => ({
      type: "message",
      id: `e-${index}`,
      parentId: index === 0 ? null : `e-${index - 1}`,
      timestamp: "2026-09-11T00:00:00.000Z",
      message: {
        role: index % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: index % 2 === 0 ? `question ${index}` : `answer ${index}` }],
      },
    }))
    const window: SessionWindow = sessionWindowOf("session-pure", entries)
    expect(window.cursor).toBe(240)
    expect(window.mentionWindow).toHaveLength(200)
    expect(window.userTexts).toEqual([
      "question 238",
      "question 236",
      "question 234",
      "question 232",
      "question 230",
      "question 228",
    ])
    expect(window.judgeTranscript).toHaveLength(6)
    expect(window.newestAssistant).toEqual({ index: 239, text: "answer 239" })
    expect(JSON.parse(JSON.stringify(window.mentionWindow[0]))).toEqual(JSON.parse(JSON.stringify(entries[40])))
  })
  test("#given picture entries #when the window is built #then stored copies carry no image data and picture bytes are no mention", () => {
    // given
    const picture = (id: string, data: string) => ({
      type: "message",
      id,
      parentId: null,
      message: {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image", data, mimeType: "image/png" },
        ],
      },
    })
    const text = (id: string, value: string) => ({
      type: "message",
      id,
      parentId: null,
      message: { role: "assistant", content: [{ type: "text", text: value }] },
    })
    const imagePart = (entry: unknown) => {
      if (!isRecord(entry) || !isRecord(entry.message) || !Array.isArray(entry.message.content)) {
        throw new Error("expected a message entry")
      }
      const part = entry.message.content.find((block) => isRecord(block) && block.type === "image")
      if (!isRecord(part)) throw new Error("expected an image part")
      return part
    }
    const settled = picture("e-picture", "aGVsbG8README")
    const entries = [settled, text("e-answer", "done")]
    const newest = picture("e-newest", "d29ybGQ=")
    const tailEntries = [text("e-before", "before"), newest]
    const documents = [{ path: "README" }]

    // when
    const window = sessionWindowOf("session-picture", entries)
    const tailWindow = sessionWindowOf("session-picture-tail", tailEntries)
    const textWindow = sessionWindowOf("session-text", [
      {
        ...text("e-text", "see README please"),
        message: { role: "user", content: [{ type: "text", text: "see README please" }] },
      },
      text("e-after", "after"),
    ])

    // then
    expect(imagePart(window.mentionWindow[0])).toEqual({ type: "image", mimeType: "image/png" })
    expect(imagePart(tailWindow.mentionWindow.at(-1))).toEqual({ type: "image", mimeType: "image/png" })
    expect(imagePart(settled).data).toBe("aGVsbG8README")
    expect(imagePart(newest).data).toBe("d29ybGQ=")
    expect(excludedPathsByWindowScan(entries, documents)).toEqual(new Set(["README"]))
    expect(excludedPathsByWindowScan(window.mentionWindow, documents)).toEqual(new Set())
    expect(excludedPathsByWindowScan(textWindow.mentionWindow, documents)).toEqual(new Set(["README"]))
  })
})

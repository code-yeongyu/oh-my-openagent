import { expect, onTestFinished, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { loadedMemoryConfig, memorySettings } from "../memory.test-support"
import { createMemoryReflectionLiveWiring } from "../wiring-reflection-live"
import { FakeExtensionAPI } from "../../../../test-support/fake-extension-api"
import { SessionManager } from "../../../senpi-test-runtime"
import { userMessage } from "../session-window.test-support"
import {
  REFLECTION_COMPLETION_ENTRY_TYPE,
  readReflectionCompletion,
  writeCompletionRecord,
  renderReflectionCompletionEntry,
} from "./completion"
import { recapFixture } from "./reflection-recap.test-support"
import { publishFinalizedReflectionRun } from "./runner-completion-publication"
import { createRetainedSession } from "./retained-session"
import { ledgerCompletionRecord } from "./run-completion-record"
import { parseReservationRunLedger } from "./reservation-run-ledger"

type Mode = "interactive" | "one-shot" | "closed" | "failed" | "silent" | "different entry"

async function fixture(separate = false) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "retained-notice-")))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const item = await recapFixture(root, { outcome: "no_changes" })
  const { context, completionsDir } = item
  const repo = context.identityPaths.repo
  const common = separate ? join(root, "git  metadata") : join(repo, ".git")
  const init = Bun.spawnSync(["git", "init", "-q", ...(separate ? ["--separate-git-dir", common] : []), repo])
  expect(init.exitCode).toBe(0)
  const folder = join(common, "omo-kept", item.record.runId)
  const record = { ...item.record, retainedFolder: folder }
  const copy = join(folder, "attempt", "system", "work.md")
  const current = join(repo, "system", "work.md")
  for (const path of [copy, current]) await mkdir(dirname(path), { recursive: true })
  await writeFile(copy, "My editor save")
  await writeFile(current, "Updated note")
  await writeCompletionRecord(completionsDir, record)
  const entries: unknown[] = []
  const read = () => readReflectionCompletion(completionsDir, record.runId)
  function createWiring(sessionId: string, identity: typeof context) {
    return createMemoryReflectionLiveWiring(
      {
        sessions: new Map([[sessionId, { context: identity }]]),
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        cwd: () => repo,
        env: {},
      },
      { current: sessionId },
      {},
    )
  }
  async function start(sessionId: string, mode: Mode = "interactive") {
    const identity = { ...context, oneShot: mode === "one-shot" }
    const wiring = createWiring(sessionId, identity)
    let leaf: unknown
    const pi = Object.assign(new FakeExtensionAPI(), {
      registerEntryRenderer() {},
      appendEntry(customType: string, data?: unknown) {
        if (customType !== REFLECTION_COMPLETION_ENTRY_TYPE) return
        if (mode === "closed") throw new Error("stale extension generation after reload")
        if (mode === "failed") throw new Error("disk full")
        if (mode === "silent") return
        if (mode === "different entry") {
          leaf = { type: "custom", customType, data: { ...record, retainedFolder: "another folder" } }
          return
        }
        leaf = { type: "custom", customType, data }
        entries.push(data)
      },
    })
    const sessionManager = { getSessionId: () => sessionId, getLeafEntry: async () => leaf }
    try {
      await wiring.bind(pi, sessionId, identity, { sessionManager }, () => {})
    } finally {
      wiring.retire(sessionId)
      await wiring.settled()
      wiring.shutdown(identity.identity)
    }
  }
  async function startEmpty() {
    const sessionManager = SessionManager.create(root, join(root, "sessions"))
    const file = sessionManager.getSessionFile()
    if (!file) throw new Error("Expected a file-backed Senpi session")
    const id = sessionManager.getSessionId()
    const wiring = createWiring(id, context)
    const pi = Object.assign(new FakeExtensionAPI(), {
      registerEntryRenderer() {},
      appendEntry: (type: string, data?: unknown) => sessionManager.appendCustomEntry(type, data),
    })
    await wiring.bind(pi, id, context, { sessionManager }, () => {})
    const settle = async () => {
      sessionManager.appendMessage(userMessage("Hello"))
      await wiring.onSettled(id, { sessionManager })
    }
    async function close() {
      wiring.retire(id)
      await wiring.settled()
      wiring.shutdown(context.identity)
      sessionManager.dispose()
    }
    return { sessionManager, file, settle, close }
  }
  return { ...item, startEmpty, root, common, folder, record, current, copy, entries, start, read }
}

test.each(["closed", "failed", "silent", "different entry", "one-shot"] as const)(
  "#given a %s session #when it cannot show a retained copy #then the next interactive session gets it once",
  async (mode) => {
    const f = await fixture()
    await f.start("first", mode)
    expect((await f.read())?.delivery.status).toBe("pending")
    await f.start("script", "one-shot")
    await f.start("second")
    await f.start("third")
    expect(f.entries).toEqual([expect.objectContaining({ retainedFolder: f.folder })])
    expect((await f.read())?.delivery).toMatchObject({ status: "consumed", sessionId: "second" })
  },
)

test("#given two interactive starts #when both see the pending record #then only one appends", async () => {
  const f = await fixture()
  await Promise.all([f.start("first"), f.start("second")])
  expect(f.entries).toHaveLength(1)
  expect(await f.read()).toMatchObject({ delivery: { status: "consumed" } })
  await rm(f.completionsDir, { recursive: true })
  await f.start("later")
  expect(f.entries).toHaveLength(1)
})

test("#given a separate Git directory #when settling #then the notice names the accessible folder", async () => {
  const f = await fixture(true)
  const completion = ledgerCompletionRecord({
    context: {
      identity: { id: f.context.identity, safeSlug: f.context.identity, paths: f.context.identityPaths },
      reservation: { readState: async () => ({}), complete: async (_, outcome) => ({ outcome }) },
      now: Date.now,
    },
    current: parseReservationRunLedger({ ...f.ledger, commonConfigPath: join(f.common, "config") }),
    decision: { outcome: "merged" },
    identity: f.record,
    finishedAt: f.record.finishedAt,
    consecutiveFailures: 0,
  })
  expect(completion.retainedFolder).toBe(f.folder)
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text }
  const view = renderReflectionCompletionEntry({ data: completion } as never, { expanded: false }, theme as never)
  expect(view?.render(400).join("")).toContain(f.folder)
})

test.each(["missing", "prematurely consumed"] as const)(
  "#given a %s completion #when a retained copy diverges later #then the folder alone can report it once",
  async (state) => {
    const f = await fixture(true)
    if (state === "missing") await rm(f.completionsDir, { recursive: true })
    else await writeCompletionRecord(f.completionsDir, { ...f.record, delivery: { status: "consumed" } })
    await writeFile(f.copy, await readFile(f.current))
    await f.start("identical")
    expect(f.entries).toEqual([])
    if (state === "missing") await rm(f.current)
    else await writeFile(f.copy, "Saved through the old handle")
    await f.start("script", "one-shot")
    expect(f.entries).toEqual([])
    await Promise.all([f.start("interactive"), f.start("also-interactive")])
    await f.start("later")
    expect(f.entries).toEqual([expect.objectContaining({ retainedFolder: f.folder })])
  },
)

test.each([
  "before record",
  "after record",
  "before append",
  "after append",
  "read back",
  "before receipt",
  "after receipt",
  "before mark",
  "after mark",
])("#given a crash %s #when a script and two sessions start #then delivery recovers and stops", async (step) => {
  const f = await fixture()
  await rm(f.completionsDir, { recursive: true })
  const input = join(f.root, "input.json")
  await writeFile(input, JSON.stringify({ context: f.context, record: f.record, completionsDir: f.completionsDir }))
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "retained-notice-crash.fixture.ts"), input, step], {
    stderr: "pipe",
  })
  const error = await new Response(child.stderr).text()
  expect(await child.exited, error).toBe(86)
  const appended = await Bun.file(input + ".entries").exists()
  if (!appended) expect((await f.read())?.delivery.status).not.toBe("consumed")
  await f.start("script", "one-shot")
  expect(f.entries).toHaveLength(0)
  await f.start("next")
  const proven = ["after receipt", "before mark", "after mark"].includes(step)
  expect(appended).toBe(!["before record", "after record", "before append"].includes(step))
  expect(f.entries).toHaveLength(proven ? 0 : 1)
  await f.start("later")
  expect(f.entries).toHaveLength(proven ? 0 : 1)
  if (step !== "before record") expect((await f.read())?.delivery.status).toBe("consumed")
})

test.each(["exit", "settle"] as const)(
  "#given an empty Senpi session #when the first turn ends with %s #then only a persisted notice counts",
  async (action) => {
    const f = await fixture()
    const { sessionManager, file, close, settle } = await f.startEmpty()
    try {
      expect(await sessionManager.getLeafEntry()).toMatchObject({ data: { retainedFolder: f.folder } })
      expect((await f.read())?.delivery.status).toBe("pending")
      if (action === "settle") {
        await settle()
        expect((await f.read())?.delivery.status).toBe("consumed")
      }
    } finally {
      await close()
    }
    if (action === "settle") {
      const resumed = SessionManager.open(file)
      try {
        const entries = (await resumed.getBranch()).filter(
          (entry) => entry.type === "custom" && entry.customType === REFLECTION_COMPLETION_ENTRY_TYPE,
        )
        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({ data: { retainedFolder: f.folder } })
      } finally {
        resumed.dispose()
      }
    }
    await f.start("later")
    expect(f.entries).toHaveLength(action === "exit" ? 1 : 0)
  },
)

test.each(["both settle", "first closes"] as const)(
  "#given two fresh Senpi sessions #when %s #then the retained notice lands in one transcript",
  async (action) => {
    const f = await fixture()
    const sessions = await Promise.all([f.startEmpty(), f.startEmpty()])
    const [one, two] = sessions
    const owner = (await one.sessionManager.getLeafEntry()) ? one : two
    const other = owner === one ? two : one
    try {
      expect(await owner.sessionManager.getLeafEntry()).toMatchObject({ data: { retainedFolder: f.folder } })
      expect(await other.sessionManager.getLeafEntry()).toBeUndefined()
      if (action === "first closes") await owner.close()
      else await owner.settle()
      await other.settle()
      expect((await f.read())?.delivery.status).toBe("consumed")
      const count = async (manager: SessionManager) =>
        (await manager.getBranch()).filter(
          (entry) => entry.type === "custom" && entry.customType === REFLECTION_COMPLETION_ENTRY_TYPE,
        ).length
      expect(await count(other.sessionManager)).toBe(action === "first closes" ? 1 : 0)
      if (action === "both settle") expect(await count(owner.sessionManager)).toBe(1)
    } finally {
      if (action === "both settle") await owner.close()
      await other.close()
    }
  },
)

test.each([false, true])(
  "#given a held reflection #when its first notice goes to a one-shot session (%s) #then only an interactive session can receive the folder",
  async (oneShot) => {
    const f = await fixture()
    await rm(f.completionsDir, { recursive: true })
    const context = { ...f.context, oneShot }
    let leaf: unknown
    const live = {
      sessionId: "first",
      identityContext: context,
      retainedSession: createRetainedSession({ sessionManager: { getLeafEntry: async () => leaf } }, () => true),
      api: {
        registerEntryRenderer() {},
        appendEntry(customType: string, data?: unknown) {
          leaf = { type: "custom", customType, data }
          f.entries.push(data)
        },
      },
    }
    await publishFinalizedReflectionRun({
      result: {
        runId: f.record.runId,
        outcome: "parent_dirty",
        integrationPending: true,
        notice: { ...f.record, outcome: "parent_dirty" },
      },
      options: {
        identity: { id: context.identity, safeSlug: context.identity, paths: context.identityPaths },
        reservation: {
          readState: async () => ({}),
          complete: async (_, outcome) => ({ outcome }),
          releaseFailedLaunch: async () => {},
        },
        resolveModelRegistry: () => undefined,
        liveSession: () => live,
      },
      ensureRenderer() {},
      mergedMetadata: async () => ({}),
      warnedHealth: () => true,
    })
    expect(f.entries).toHaveLength(oneShot ? 0 : 1)
    await f.start("next")
    expect(f.entries).toEqual([expect.objectContaining({ retainedFolder: f.folder })])
    expect(await f.read()).toBeNull()
    await writeCompletionRecord(f.completionsDir, f.record)
    await f.start("after-settlement")
    expect(f.entries).toHaveLength(1)
    expect((await f.read())?.delivery.status).toBe("consumed")
  },
)

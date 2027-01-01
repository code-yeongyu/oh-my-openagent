import { afterEach, expect, test } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildIdentityPaths, TranscriptJournal } from "@oh-my-opencode/memory-core"
import { SessionManager } from "../../senpi-test-runtime"
import { createMemoryIdentityContext } from "./context"
import { createMemoryJournalWiring } from "./journal-wiring"
import { MemoryFakeExtensionAPI, componentContext, loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { assistantMessage, toolResultMessage } from "./session-window.test-support"
import { rmEfaultTolerant } from "./teardown.test-support"
import { createMemoryWiring } from "./wiring"

const managers: SessionManager[] = []
const roots: string[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.dispose()
    await manager.whenBlobsReleased()
  }
  for (const root of roots.splice(0)) await rmEfaultTolerant(root, { recursive: true, force: true })
})

const texts = ["Buy tickets", "Pack water", "Find the platform", "Board the train"]
async function compactedSession(fork: boolean) {
  const root = await mkdtemp(join(tmpdir(), "journal-compaction-"))
  roots.push(root)
  const dir = join(root, "sessions")
  const original = SessionManager.create(root, dir)
  managers.push(original)
  const ids = texts.map((content, i) =>
    original.appendOwnedMessage(
      { role: "user", content, timestamp: Date.UTC(2026, 0, 1, 10, i) },
      { inputAttribution: "agent", inputSender: { id: "porter", label: "Porter" } },
    ),
  )
  original.appendCompaction("Travel plans", ids[3], 300)
  const file = original.getSessionFile()
  if (!file) throw new Error("The session was not saved")
  const manager = fork ? SessionManager.forkFrom(file, root, dir) : SessionManager.open(file)
  managers.push(manager)
  expect((await manager.getBranch()).filter((entry) => entry.type === "message").map((entry) => entry.id)).toEqual([
    ids[3],
  ])
  const paths = buildIdentityPaths(root, "train")
  const sessionId = manager.getSessionId()
  const journalDir = join(paths.transcripts, sessionId)
  const rows = () => new TranscriptJournal({ journalDir }).readEntries()
  return { root, paths, manager, sessionId, rows }
}

test("#given four inputs compacted to one #when a resumed session binds #then the journal catches up with senders before a turn", async () => {
  const { root, paths, manager, sessionId, rows } = await compactedSession(false)
  const identity = createMemoryIdentityContext({
    identity: "train",
    identityPaths: paths,
    binding: { identity: "train", repoPathHash: "hash", boundAt: 1 },
  })
  const pi = new MemoryFakeExtensionAPI()
  const wiring = createMemoryWiring({
    sessions: new Map([[sessionId, { context: identity }]]),
    loadConfig: () => loadedMemoryConfig(memorySettings()),
    cwd: () => root,
    env: {},
  })
  wiring.registerStatic(pi, componentContext())
  try {
    await wiring.afterBind(pi, sessionId, identity, { sessionManager: manager })
    expect(await rows()).toMatchObject(
      texts.map((text) => ({
        text,
        origin: "agent",
        sender: { id: "porter", label: "Porter" },
      })),
    )
  } finally {
    await wiring.onSessionShutdown({ reason: "reload", sessionId, deadlineAt: Date.now() + 5000 })
  }
})

test("#given a fork of a compacted session #when it settles and opens again #then each inherited message appears once", async () => {
  const { paths, manager, rows } = await compactedSession(true)
  const pi = new MemoryFakeExtensionAPI()
  createMemoryJournalWiring({ identityPaths: paths }).register(pi)
  const ctx = { sessionManager: manager }
  const opened = await pi.dispatch("session_start", {}, ctx)
  const next = "Take a seat"
  manager.appendMessage({ role: "user", content: next, timestamp: Date.now() })
  const settled = await pi.dispatch("agent_settled", {}, ctx)
  const file = manager.getSessionFile()
  if (!file) throw new Error("The fork was not saved")
  const reopened = SessionManager.open(file)
  managers.push(reopened)
  const fresh = new MemoryFakeExtensionAPI()
  createMemoryJournalWiring({ identityPaths: paths }).register(fresh)
  await fresh.dispatch("session_start", {}, { sessionManager: reopened })

  expect((await rows()).map((row) => row.kind === "user" && row.text)).toEqual([...texts, next])
  expect((await rows()).map((row) => row.recovered)).toEqual([true, true, true, undefined, undefined])
  expect(opened).toEqual([{ appended: 4, skipped: 0 }])
  expect(settled).toEqual([{ appended: 1, skipped: 1 }])
})

test("#given a tool ID reused across compaction #when catching up #then each result belongs only to its own call", async () => {
  const root = await mkdtemp(join(tmpdir(), "journal-tool-calls-"))
  roots.push(root)
  const session = SessionManager.create(root, join(root, "sessions"))
  managers.push(session)
  const call = (path: string) =>
    session.appendMessage(assistantMessage("", { id: "call_1", name: "read", arguments: { path } }))
  call("apple")
  session.appendMessage(toolResultMessage("call_1", "apple"))
  call("lemon")
  const kept = call("pear")
  session.appendMessage(toolResultMessage("call_1", "pear"))
  session.appendCompaction("Fruit", kept, 300)
  const file = session.getSessionFile()
  if (!file) throw new Error("The session was not saved")
  const manager = SessionManager.open(file)
  managers.push(manager)

  const wiring = createMemoryJournalWiring({ identityPaths: buildIdentityPaths(root, "fruit") })
  await wiring.catchUpSession({ sessionManager: manager })
  const rows = await wiring.journalFor(manager.getSessionId()).readEntries()

  expect(rows.map((row) => row.recovered)).toEqual([true, true, undefined])
  expect(rows.filter((row) => row.kind === "tool_call").map((row) => [row.argsText, row.resultText])).toEqual([
    [JSON.stringify({ path: "apple" }), "apple"],
    [JSON.stringify({ path: "lemon" }), undefined],
    [JSON.stringify({ path: "pear" }), "pear"],
  ])
})

import { onTestFinished } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../../test-support/fake-extension-api"
import { loadedMemoryConfig, memorySettings } from "../memory.test-support"
import { createMemoryReflectionLiveWiring } from "../wiring-reflection-live"
import { recapFixture } from "./reflection-recap.test-support"

export async function retainedFixture(separate = false) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "kept-session-")))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const item = await recapFixture(root, { outcome: "no_changes", finishedAt: new Date().toISOString() })
  const { context, completionsDir, record } = item
  const repo = context.identityPaths.repo
  const common = separate ? join(root, "git metadata") : join(repo, ".git")
  const init = Bun.spawnSync(["git", "init", "-q", ...(separate ? ["--separate-git-dir", common] : []), repo])
  if (init.exitCode) throw new Error(init.stderr.toString())
  const kept = join(common, "omo-kept")
  mkdirSync(kept)
  const current = join(repo, "work.md")
  writeFileSync(current, "New text")
  function save(id: string, text = "Editor save", subdir = "") {
    const folder = join(kept, id, "attempt", subdir)
    mkdirSync(folder, { recursive: true })
    const path = join(folder, "work.md")
    writeFileSync(path, text)
    return path
  }
  function queue(id: string) {
    mkdirSync(completionsDir, { recursive: true })
    writeFileSync(
      join(completionsDir, id + ".json"),
      JSON.stringify({ ...record, runId: id, retainedFolder: join(kept, id) }),
    )
  }
  const entries: unknown[] = []
  const notices: string[] = []
  let counter = 0
  async function start(
    mode = "interactive",
    onNotice?: (message: string, close: () => void) => void,
    bound?: () => void,
  ) {
    const sessionId = "session-" + ++counter
    const identity = { ...context, oneShot: mode === "one-shot" }
    const wiring = createMemoryReflectionLiveWiring(
      {
        sessions: new Map([[sessionId, { context: identity }]]),
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        cwd: () => repo,
        env: {},
      },
      { current: sessionId },
      {},
    )
    let leaf: unknown
    const pi = Object.assign(new FakeExtensionAPI(), {
      registerEntryRenderer() {},
      appendEntry(customType: string, data?: unknown) {
        entries.push(data)
        leaf = { type: "custom", customType, data }
      },
    })
    const sessionManager = { getSessionId: () => sessionId, getLeafEntry: async () => leaf }
    const ui = {
      setStatus() {},
      notify(message: string) {
        if (!message.includes("omo-kept")) return
        if (mode === "failed") throw new Error("Display failed")
        notices.push(message)
        onNotice?.(message, () => wiring.retire(sessionId))
      },
    }
    try {
      await wiring.bind(
        pi,
        sessionId,
        identity,
        {
          sessionManager,
          mode: mode === "rpc" ? "rpc" : "tui",
          hasUI: mode !== "headless",
          ui: mode === "no-ui" ? undefined : ui,
        },
        () => {},
      )
      bound?.()
      if (mode === "closed") wiring.retire(sessionId)
      await wiring.settled()
    } finally {
      wiring.retire(sessionId)
      wiring.shutdown(identity.identity)
    }
  }
  return { ...item, root, repo, common, kept, current, save, queue, entries, notices, start }
}

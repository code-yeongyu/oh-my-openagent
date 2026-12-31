import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createDeviceItemStore } from "./adapters/device-item-store"
import { createGitSyncRepo } from "./adapters/git-sync-repo"
import { SyncEngine } from "./engine"
import type { CycleProgress } from "./engine-types"
import type { BatchPayload, Clock, Sealer, Transport, Verifier, WriterLock } from "./ports"

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  })
}

const clock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const t = setTimeout(fn, ms)
    return () => clearTimeout(t)
  },
}

const lock: WriterLock = {
  withLock: (fn) => fn(),
}

test("#16138: large first sync yields so event-loop timers fire on time, reports visible progress, and drains owed renders", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-sync-16138-"))
  const stateDir = await mkdtemp(join(tmpdir(), "omo-sync-16138-state-"))
  dirs.push(root, stateDir)

  git(root, ["init", "-q"])
  await mkdir(join(root, "notes"), { recursive: true })
  const fileCount = 40
  const body = Array.from({ length: 120 }, (_, j) => `- fact line ${j}: detailed memory entry`).join("\n") + "\n"
  for (let i = 0; i < fileCount; i += 1) {
    await writeFile(
      join(root, "notes", `note-${String(i).padStart(3, "0")}.md`),
      `---\ndescription: note ${i}\n---\n${body}`,
    )
  }
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "initial large memory"])

  const pushedPayloads: BatchPayload[] = []
  let seq = 0
  const sealer: Sealer = {
    limitBytes: 1_000_000,
    recordBytes: (key, bytes) => Buffer.byteLength(key, "utf8") + bytes + 64,
    seal: async (_id, _base, payload) => {
      pushedPayloads.push(payload)
      return { bytes: new Uint8Array([1, 2, 3]), epoch: 1, link: "l1", recordSig: "s1" }
    },
  }
  const verifier: Verifier = {
    verifyEntry: async () => ({ ok: false, code: "content_hash" }),
    verifySnapshot: async () => ({ ok: false, code: "content_hash" }),
  }
  const transport: Transport = {
    subscribe: () => () => undefined,
    pull: async () => ({ entries: [], more: false, snapshot: null, head: 0 }),
    download: async () => new Uint8Array(),
    reserve: async () => "up-1",
    upload: async () => undefined,
    append: async () => {
      seq += 1
      return { ok: true, seq }
    },
  }

  const repo = createGitSyncRepo({ root })
  const store = createDeviceItemStore({
    stateDir,
    memoryRoot: root,
    syncDir: join(repo.gitDir, "omo-sync"),
    machineId: "test-machine-16138",
  })
  const engine = new SyncEngine({
    repo,
    store,
    sealer,
    verifier,
    transport,
    lock,
    clock,
    space: "space-16138",
  })

  // Measure event-loop responsiveness while the full first sync runs on this same JS thread.
  let timerTicks = 0
  const observedProgress: CycleProgress[] = []
  const ticker = setInterval(() => {
    timerTicks += 1
    const p = engine.progress()
    if (p !== null) observedProgress.push(p)
  }, 5)

  try {
    const start = performance.now()
    const report = await engine.runCycle()
    const elapsed = performance.now() - start
    expect(report.pushed).toBe(true)
    expect(report.refused).toBe(0)
    expect(pushedPayloads.reduce((n, p) => n + p.items.length, 0)).toBe(fileCount)
    expect(timerTicks).toBeGreaterThan(0)
    expect(observedProgress.length).toBeGreaterThan(0)
    expect(observedProgress.some((p) => p.total >= fileCount && p.completed > 0)).toBe(true)
    expect(engine.progress()).toBeNull()
    expect(elapsed).toBeLessThan(15_000)
  } finally {
    clearInterval(ticker)
  }
})

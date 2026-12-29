import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FRONTMATTER_NORMALIZATION_MARKER } from "@oh-my-opencode/memory-core"
import { rmSyncEfaultTolerant } from "./teardown.test-support"

import { ensureIdentityRuntimeDirs } from "./context"
import type { MemoryIdentityContext } from "./context"
import type { MemoryIdentityRuntime } from "./identity-runtime"
import { createMemoryComponent } from "./index"
import { componentContext, loadedMemoryConfig, memorySettings, MemoryFakeExtensionAPI } from "./memory.test-support"
import { TRANSIENT_DIRNAME } from "./transient-identity"
import { createMemoryTools } from "./tools"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

function fixture(): { readonly cwd: string; readonly memoryHome: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-memory-transient-run-"))
  roots.push(root)
  return { cwd: join(root, "project"), memoryHome: join(root, "memory") }
}

function sessionEventContext(hasUI: boolean): unknown {
  return {
    hasUI,
    sessionManager: {
      getBranch: async () => [],
      getEntryCount: () => [].length,
      getEntries: async () => [],
      getSessionId: () => "session-transient",
    },
    ui: { notify: () => {} },
  }
}

function fakeRuntime(): MemoryIdentityRuntime {
  return {
    launch: () => {},
    reconcile: async () => {},
  } as unknown as MemoryIdentityRuntime
}

async function bind(options: { readonly hasUI: boolean }): Promise<{
  readonly pi: MemoryFakeExtensionAPI
  readonly context: MemoryIdentityContext
  readonly memoryHome: string
  shutdown(): Promise<void>
}> {
  const { cwd, memoryHome } = fixture()
  const pi = new MemoryFakeExtensionAPI()
  let captured: MemoryIdentityContext | undefined
  createMemoryComponent({
    env: { OMO_MEMORY_HOME: memoryHome },
    loadConfig: () => loadedMemoryConfig(memorySettings()),
    resolveCwd: () => cwd,
    createRuntime: (context) => {
      captured = context
      return fakeRuntime()
    },
  }).register(pi, componentContext())

  const eventCtx = sessionEventContext(options.hasUI)
  await pi.dispatch("session_start", { type: "session_start" }, eventCtx)
  expect(captured).toBeUndefined()
  await pi.dispatch("input", { source: "interactive", inputId: "transient-input", text: "Continue." }, eventCtx)
  await pi.dispatch("input_disposition", { inputId: "transient-input", disposition: "started" }, eventCtx)
  await pi.dispatch("agent_settled", { type: "agent_settled" }, eventCtx)
  if (captured === undefined) throw new Error("the first accepted settle did not create the memory runtime")
  return {
    pi,
    context: captured,
    memoryHome,
    shutdown: async () => {
      await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, eventCtx)
    },
  }
}

describe("transient one-shot memory runs", () => {
  test("#given a new transient identity #when a memory tool creates its repository #then legacy normalization is not run", async () => {
    const bound = await bind({ hasUI: false })
    try {
      expect(bound.context.identityPaths.root).not.toBe(bound.context.durableRoot)
      const [tool] = createMemoryTools(() => bound.context)
      const result = await tool.execute("transient-write", {
        command: "create",
        reason: "Remember a note",
        file_path: "reference/note.md",
        description: "Note",
      })
      expect(result.isError).toBeUndefined()
      expect(existsSync(join(bound.context.identityPaths.repo, "reference", "note.md"))).toBe(true)
      expect(existsSync(join(bound.context.identityPaths.repo, ".git", FRONTMATTER_NORMALIZATION_MARKER))).toBe(false)
    } finally {
      await bound.shutdown()
    }
  })

  test("#given a headless one-shot run #when it writes runtime state #then nothing lands under the agents root and the run root is reclaimed at shutdown", async () => {
    const bound = await bind({ hasUI: false })

    await ensureIdentityRuntimeDirs(bound.context.identityPaths)

    const transientArea = join(bound.memoryHome, TRANSIENT_DIRNAME)
    expect(bound.context.identityPaths.root.startsWith(transientArea)).toBe(true)
    expect(existsSync(bound.context.identityPaths.transcripts)).toBe(true)
    expect(existsSync(join(bound.memoryHome, "agents"))).toBe(false)

    await bound.shutdown()

    expect(readdirSync(transientArea)).toEqual([])
    expect(existsSync(join(bound.memoryHome, "agents"))).toBe(false)
  })

  test("#given an interactive run #when it writes runtime state #then the durable identity directory is used and kept", async () => {
    const bound = await bind({ hasUI: true })

    await ensureIdentityRuntimeDirs(bound.context.identityPaths)

    expect(bound.context.identityPaths.root.startsWith(join(bound.memoryHome, "agents"))).toBe(true)
    await bound.shutdown()
    expect(existsSync(bound.context.identityPaths.transcripts)).toBe(true)
    expect(existsSync(join(bound.memoryHome, TRANSIENT_DIRNAME))).toBe(false)
  })

  test("#given an enabled memory component #when it registers #then the transient sweep runs for the resolved memory root without any user action", async () => {
    const { cwd, memoryHome } = fixture()
    const pi = new MemoryFakeExtensionAPI()
    const swept: string[] = []
    const started = new Promise<void>((resolve) => {
      createMemoryComponent({
        env: { OMO_MEMORY_HOME: memoryHome },
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        resolveCwd: () => cwd,
        sweepTransientRuns: (input) => {
          swept.push(input.memoryRoot)
          resolve()
          return Promise.resolve({ removedRuns: 0, removedIdentities: 0, promoted: 0, stranded: 0, kept: 0 })
        },
      }).register(pi, componentContext())
    })

    await started

    expect(swept).toEqual([memoryHome])
  })

  test("#given one engine process #when it opens many sessions on one memory root #then the transient sweep runs once, and never inside an open", async () => {
    // given
    const { cwd, memoryHome } = fixture()
    let sweeps = 0
    let firstSweep: () => void = () => undefined
    const swept = new Promise<void>((resolve) => {
      firstSweep = resolve
    })
    const open = (): number => {
      createMemoryComponent({
        env: { OMO_MEMORY_HOME: memoryHome },
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        resolveCwd: () => cwd,
        transientSweepDeferMs: 0,
        sweepTransientRuns: () => {
          sweeps += 1
          firstSweep()
          return Promise.resolve({ removedRuns: 0, removedIdentities: 0, promoted: 0, stranded: 0, kept: 0 })
        },
      }).register(new MemoryFakeExtensionAPI(), componentContext())
      return sweeps
    }

    // when
    const sweepsSeenByEachOpen = Array.from({ length: 5 }, open)
    await swept
    open()

    // then
    expect(sweepsSeenByEachOpen).toEqual([0, 0, 0, 0, 0])
    expect(sweeps).toBe(1)
  })

  test("#given a session that shuts down before its deferred sweep started #when the process opens another session #then that session still sweeps", async () => {
    // given
    const { cwd, memoryHome } = fixture()
    const roots: string[] = []
    const component = (deferMs: number, onSweep: () => void) =>
      createMemoryComponent({
        env: { OMO_MEMORY_HOME: memoryHome },
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        resolveCwd: () => cwd,
        createRuntime: () => fakeRuntime(),
        transientSweepDeferMs: deferMs,
        sweepTransientRuns: (input) => {
          roots.push(input.memoryRoot)
          onSweep()
          return Promise.resolve({ removedRuns: 0, removedIdentities: 0, promoted: 0, stranded: 0, kept: 0 })
        },
      })
    const first = new MemoryFakeExtensionAPI()
    component(60_000, () => undefined).register(first, componentContext())
    await first.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, sessionEventContext(false))

    // when
    const swept = new Promise<void>((resolve) => {
      component(0, resolve).register(new MemoryFakeExtensionAPI(), componentContext())
    })
    await swept

    // then
    expect(roots).toEqual([memoryHome])
  })
})

import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmEfaultTolerant } from "./teardown.test-support"

import { buildIdentityPaths } from "@oh-my-opencode/memory-core"

import type { SenpiExtensionAPI } from "../../extension/types"
import { createMemoryIdentityContext, type MemoryIdentityContext } from "./context"
import {
  createMemoryRpcBridge,
  MEMORY_STATUS_RPC_METHOD,
  type MemoryRpcBridge,
  type MemoryRpcSnapshot,
} from "./memory-rpc-bridge"
import * as health from "./worker/health"

/** The engine's channel: it emits here when an RPC client subscribes, and not again after a reload. */
const SUBSCRIBED = "senpi:extension-rpc-subscribed"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rmEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })),
  )
})

async function contextFixture(): Promise<MemoryIdentityContext> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-rpc-subscriber-")))
  roots.push(root)
  return createMemoryIdentityContext({
    identity: "agent-test",
    identityPaths: buildIdentityPaths(root, "agent-test"),
    binding: { identity: "agent-test", repoPathHash: "hash", boundAt: 1 },
  })
}

function generation(context: MemoryIdentityContext) {
  const emits: MemoryRpcSnapshot[] = []
  const published = Promise.withResolvers<MemoryRpcSnapshot>()
  const listeners = new Map<string, (payload: unknown) => void>()
  const handlers = new Map<string, (data: unknown) => unknown>()
  let gitReads = 0
  const pi = {
    rpc: {
      emit: (_name: string, data: unknown) => {
        emits.push(data as MemoryRpcSnapshot)
        published.resolve(data as MemoryRpcSnapshot)
      },
      handle: (name: string, handler: (data: unknown) => unknown) => {
        handlers.set(name, handler)
      },
    },
    events: {
      emit: () => {},
      on: (name: string, handler: (payload: unknown) => void) => {
        listeners.set(name, handler)
        return () => listeners.delete(name)
      },
    },
  } as unknown as SenpiExtensionAPI
  const bridge: MemoryRpcBridge = createMemoryRpcBridge(pi, {
    resolveContext: () => context,
    activeRun: () => undefined,
    createGitRepo: () => ({
      head: async () => {
        gitReads += 1
        return "0123456789abcdef0123456789abcdef01234567"
      },
      headCommitTimestamp: async () => null,
      headSubject: async () => null,
      status: async () => "",
      lsTreeBlobs: async () => [],
      readBlobs: async () => new Map(),
    }),
  })
  return {
    bridge,
    emits,
    handlers,
    published: published.promise,
    gitReads: () => gitReads,
    subscribe: () => listeners.get(SUBSCRIBED)?.(() => {}),
  }
}

describe("memory rpc bridge subscribers", () => {
  test("#given no subscribed client #when the session binds and settles #then no completion record or git state is read", async () => {
    // given
    const host = generation(await contextFixture())
    const healthReads = spyOn(health, "readReflectionHealth")
    try {
      host.bridge.attach("terminal-only")

      // when
      await host.bridge.sync()
      await host.bridge.syncJournal([])

      // then
      expect(healthReads).not.toHaveBeenCalled()
      expect(host.gitReads()).toBe(0)
      expect(host.emits).toEqual([])
    } finally {
      healthReads.mockRestore()
    }
  })

  test("#given no subscribed client #when the status is pulled #then the pull still answers with the full snapshot", async () => {
    // given
    const host = generation(await contextFixture())
    host.bridge.attach("pull-only")

    // when
    const snapshot = await host.handlers.get(MEMORY_STATUS_RPC_METHOD)?.({})

    // then
    expect(snapshot).toMatchObject({ identity: "agent-test", journal: { sessionId: "pull-only" } })
  })

  test("#given a client subscribed before the bind #when the bind syncs #then it receives the full snapshot", async () => {
    // given
    const host = generation(await contextFixture())
    host.subscribe()
    host.bridge.attach("subscribed-first")

    // when
    await host.bridge.sync()

    // then
    expect(host.emits).toHaveLength(1)
    expect(host.emits[0]?.nonJournalState).toBeUndefined()
  })

  test("#given a bound session #when its first client subscribes #then the full snapshot follows without waiting for a settle", async () => {
    // given
    const host = generation(await contextFixture())
    host.bridge.attach("subscribed-late")
    await host.bridge.sync()

    // when
    host.subscribe()

    // then
    expect((await host.published).nonJournalState).toBeUndefined()
  })

  test("#given a subscribed session #when a reload replaces the extension #then the client keeps receiving updates", async () => {
    // given
    const context = await contextFixture()
    const before = generation(context)
    before.subscribe()
    before.bridge.attach("reloaded")
    before.bridge.detach()

    // when
    const after = generation(context)
    after.bridge.attach("reloaded")
    await after.bridge.sync()

    // then
    expect(after.emits).toHaveLength(1)
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Timers } from "@oh-my-opencode/device-service-core/device-service"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import { createGatewayStore } from "./gateway/store"
import type { ThreadHost, ThreadHostSession } from "./tools"

// #15974: threads.release honours the call's signal and deadline_ms (contract/cancellation.ts). A stop before
// release_session left this device answers cancelled (signal) or timeout (deadline) and releases nothing; one after it
// answers idempotency_uncertain (the host may have released). Time is a virtual clock; nothing sleeps.

const SOCKET = "/tmp/i-3333333333333333.sock"
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Hooks = { onRead?: () => void; holdRelease?: () => void }

function virtualClock() {
  let now = 1_000_000
  const timers = new Set<{ readonly at: number; readonly fire: () => void }>()
  const clock: Timers = {
    now: () => now,
    after: (ms, fire) => {
      const timer = { at: now + ms, fire }
      timers.add(timer)
      return () => {
        timers.delete(timer)
      }
    },
  }
  const advance = (ms: number): void => {
    now += ms
    for (const timer of [...timers].filter((candidate) => candidate.at <= now)) {
      timers.delete(timer)
      timer.fire()
    }
  }
  return { clock, advance }
}

function world() {
  const hooks: Hooks = {}
  const released: string[] = []
  const session: ThreadHostSession = {
    sessionId: "rpc-1",
    durableSessionId: "dur-host",
    cwd: process.cwd(),
    name: "host lane",
    status: "open",
    socket: SOCKET,
    endpoint_kind: "rpc_host",
  }
  const unused = async (): Promise<never> => {
    throw new Error("not used by a release")
  }
  const host: ThreadHost = {
    socket: SOCKET,
    listSessions: async () => [session],
    listView: async () => {
      const read = hooks.onRead
      hooks.onRead = undefined
      read?.()
      return {
        sessions: [session],
        hosts: [
          { socket: SOCKET, list_sessions: { sessions: [session] }, endpoint_kind: "rpc_host", alive: true as const },
        ],
        disk: [],
      }
    },
    openSession: unused,
    getMessages: unused,
    getState: unused,
    prompt: unused,
    interrupt: unused,
    setSessionName: unused,
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
    gateway: {
      wake: async () => ({ admitted: [] }),
      releaseSession: async (endpoint) => {
        released.push(endpoint.durable_session_id)
        const hold = hooks.holdRelease
        if (hold !== undefined) {
          hooks.holdRelease = undefined
          hold()
          return await new Promise(() => undefined)
        }
        return {
          success: true,
          data: {
            released: true,
            session_path: "/s.jsonl",
            attachments: 0,
            dropped: { deliveries: [], user_messages: [] },
          },
        }
      },
    },
  }
  const agentDir = mkdtempSync(join(tmpdir(), "release-waits-"))
  const store = createGatewayStore({ agentDir })
  const time = virtualClock()
  const root = assembleOmoSdk(
    { agentDir, cwd: process.cwd(), uid: 501, user: "qa", ports: { host, store, remoteTimers: time.clock } },
    {},
  )
  cleanups.push(async () => {
    await root.dispose()
    rmSync(agentDir, { recursive: true, force: true })
  })
  return { root, hooks, released, time }
}

const codeOf = (answer: unknown): unknown => (answer as { error?: { code?: unknown } }).error?.code

describe("threads.release's wait options on the root (#15974)", () => {
  test("#given a signal that has already aborted #then cancelled and nothing is released", async () => {
    const { root, released } = world()
    const controller = new AbortController()
    controller.abort()
    expect(codeOf(await root.threads.release({ thread: "dur-host" }, { signal: controller.signal }))).toBe("cancelled")
    expect(released).toEqual([])
  })

  test("#given a signal that aborts while the release locates its thread #then cancelled and nothing is released", async () => {
    const { root, hooks, released } = world()
    const controller = new AbortController()
    hooks.onRead = () => controller.abort()
    expect(codeOf(await root.threads.release({ thread: "dur-host" }, { signal: controller.signal }))).toBe("cancelled")
    expect(released).toEqual([])
  })

  test("#given a deadline that passes while the release locates its thread #then timeout and nothing is released", async () => {
    const { root, hooks, released, time } = world()
    hooks.onRead = () => time.advance(1_001)
    expect(codeOf(await root.threads.release({ thread: "dur-host" }, { deadline_ms: 1_000 }))).toBe("timeout")
    expect(released).toEqual([])
  })

  test("#given a signal that aborts after release_session was sent #then idempotency_uncertain, never cancelled", async () => {
    const { root, hooks, released } = world()
    const controller = new AbortController()
    hooks.holdRelease = () => controller.abort()
    expect(await root.threads.release({ thread: "dur-host" }, { signal: controller.signal })).toMatchObject({
      kind: "error",
      error: { code: "idempotency_uncertain", details: { reason: "cancelled", phase: "sent" } },
    })
    expect(released).toEqual(["dur-host"])
  })

  test("#given a deadline that passes after release_session was sent #then idempotency_uncertain naming the deadline", async () => {
    const { root, hooks, released, time } = world()
    hooks.holdRelease = () => time.advance(1_001)
    expect(await root.threads.release({ thread: "dur-host" }, { deadline_ms: 1_000 })).toMatchObject({
      kind: "error",
      error: { code: "idempotency_uncertain", details: { reason: "timeout", phase: "sent" } },
    })
    expect(released).toEqual(["dur-host"])
  })

  test("#given a wait it never loses #then the same answer as without options", async () => {
    const withWait = await world().root.threads.release(
      { thread: "dur-host" },
      { signal: new AbortController().signal, deadline_ms: 60_000 },
    )
    expect(withWait).toEqual(await world().root.threads.release({ thread: "dur-host" }))
    expect(withWait).toMatchObject({ kind: "ok", value: { success: true } })
  })
})

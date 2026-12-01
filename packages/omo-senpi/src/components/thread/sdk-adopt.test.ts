import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import type { ReleaseSessionReply } from "./gateway/adapter"
import { createGatewayStore } from "./gateway/store"
import type { ThreadHost, ThreadHostSession } from "./tools"

// #15974: threads.adopt is `omo daemon adopt`'s release and launch plan as SDK data. The host the thread is on releases
// it; the answer names the session file, the folder and the queued input to replay in order.

const SOCKET = "/tmp/i-4444444444444444.sock"
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const releasedReply = (userMessages: readonly string[] = []): ReleaseSessionReply => ({
  success: true,
  data: {
    released: true,
    session_path: "/sessions/dur-host.jsonl",
    attachments: 0,
    dropped: { deliveries: [], user_messages: userMessages },
  },
})

function world(replies: readonly ReleaseSessionReply[], session: Partial<ThreadHostSession> = {}) {
  const requests: unknown[] = []
  const listed: ThreadHostSession = {
    sessionId: "rpc-1",
    durableSessionId: "dur-host",
    cwd: process.cwd(),
    name: "host lane",
    status: "open",
    socket: SOCKET,
    endpoint_kind: "rpc_host",
    ...session,
  }
  const unused = async (): Promise<never> => {
    throw new Error("not used by an adopt")
  }
  const host: ThreadHost = {
    socket: SOCKET,
    listSessions: async () => [listed],
    listView: async () => ({
      sessions: [listed],
      hosts: [
        {
          socket: SOCKET,
          list_sessions: { sessions: [listed] },
          endpoint_kind: listed.endpoint_kind ?? "rpc_host",
          alive: true as const,
        },
      ],
      disk: [],
    }),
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
      releaseSession: async (_endpoint, request) => {
        requests.push(request)
        return replies[Math.min(requests.length, replies.length) - 1] ?? releasedReply()
      },
    },
  }
  const agentDir = mkdtempSync(join(tmpdir(), "adopt-"))
  const store = createGatewayStore({ agentDir })
  const root = assembleOmoSdk({ agentDir, cwd: process.cwd(), uid: 501, user: "qa", ports: { host, store } }, {})
  cleanups.push(async () => {
    await root.dispose()
    rmSync(agentDir, { recursive: true, force: true })
  })
  return { root, requests }
}

describe("threads.adopt on the root (#15974)", () => {
  test("#given a thread a host holds #then it is released for a takeover and the plan names its file and folder", async () => {
    const { root, requests } = world([releasedReply()])
    expect(await root.threads.adopt({ thread: "dur-host" })).toMatchObject({
      kind: "ok",
      thread: "dur-host",
      session_path: "/sessions/dur-host.jsonl",
      cwd: process.cwd(),
      replay: [],
      release: { success: true },
    })
    expect(requests).toEqual([{ reason: "takeover" }])
  })

  test("#given interrupt and force #then the release carries both", async () => {
    const { root, requests } = world([releasedReply()])
    await root.threads.adopt({ thread: "dur-host", interrupt: true, force: true })
    expect(requests).toEqual([{ reason: "takeover", interrupt: true, force: true }])
  })

  test("#given queued input the interrupt took out #then it replays in order, blank and @-led messages left out of the replay", async () => {
    const { root } = world([releasedReply(["first", "  ", "@file.md", "second"])])
    const adopted = await root.threads.adopt({ thread: "dur-host", interrupt: true })
    expect(adopted).toMatchObject({ kind: "ok", replay: ["first", "second"] })
    expect(adopted).toMatchObject({
      release: { data: { dropped: { user_messages: ["first", "@file.md", "second"] } } },
    })
  })

  test("#given a release_failed whose second ask finds the session gone #then the first ask's take is the plan", async () => {
    const { root, requests } = world(
      [
        {
          success: false,
          error: "release_failed",
          errorData: { dropped: { deliveries: [], user_messages: ["kept"] } },
        },
        { success: false, error: "unknown_session" },
      ],
      { sessionPath: "/sessions/dur-host.jsonl" } as Partial<ThreadHostSession>,
    )
    const adopted = await root.threads.adopt({ thread: "dur-host", interrupt: true })
    expect(requests).toHaveLength(2)
    expect(adopted).toMatchObject({ kind: "ok", replay: ["kept"] })
  })

  test.each([
    ["turn_active", "turn_active"],
    ["unknown_session", "not_found"],
    ["release_failed", "internal_error"],
    ["attached", "unsupported"],
    ["session_busy", "unsupported"],
  ] as const)(
    "#given the host refuses with %s #then the adopt answers %s and names the reason",
    async (reason, code) => {
      const { root } = world([{ success: false, error: reason }])
      expect(await root.threads.adopt({ thread: "dur-host" })).toMatchObject({
        kind: "error",
        error: { code, details: { reason } },
      })
    },
  )

  test("#given a terminal session #then it is refused as already a terminal and nothing is released", async () => {
    const { root, requests } = world([releasedReply()], { endpoint_kind: "tui" })
    expect(await root.threads.adopt({ thread: "dur-host" })).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { reason: "already_terminal" } },
    })
    expect(requests).toEqual([])
  })

  test("#given a signal that has already aborted #then cancelled and nothing is released", async () => {
    const { root, requests } = world([releasedReply()])
    const controller = new AbortController()
    controller.abort()
    expect(await root.threads.adopt({ thread: "dur-host" }, { signal: controller.signal })).toMatchObject({
      kind: "error",
      error: { code: "cancelled" },
    })
    expect(requests).toEqual([])
  })
})

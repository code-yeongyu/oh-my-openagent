// #12989: on a host where one endpoint enumeration (`host status --all`) takes longer than the cache window, the
// window was stamped when the enumeration started, so its answer arrived already expired: the next view enumerated
// again, and a caller arriving while it ran started a second one. A send paid one enumeration per view.
import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { resolve } from "node:path"

import { createLiveThreadSurface } from "./live-surface"
import { createSurfaceDialer } from "./live-surface-dial"
import { HOST_ENDPOINTS_CACHE_TTL_MS, HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS } from "./live-surface-enumeration"
import type { HostEndpointReport } from "./live-surface-host-status"
import { createEndpointLister } from "./live-surface-listing"

const SLOW_ENUMERATION_MS = HOST_ENDPOINTS_CACHE_TTL_MS + 1_000

function slowHost(firstAnswer: readonly HostEndpointReport[] = []) {
  let clock = 1_000
  let calls = 0
  const pending: Array<() => void> = []
  const surface = createLiveThreadSurface({} as never, {
    env: { SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock" },
    exists: () => false,
    registry: async () => [],
    now: () => clock,
    monotonic: () => clock,
    statusAll: async (): Promise<readonly HostEndpointReport[]> => {
      calls += 1
      // Only the first enumeration is slow; any later one answers at once, so a duplicate is counted, not hung on.
      if (calls === 1) {
        await new Promise<void>((done) => pending.push(done))
        return firstAnswer
      }
      return []
    },
  })
  return {
    surface,
    calls: () => calls,
    advance: (ms: number) => {
      clock += ms
    },
    finishEnumeration: () => {
      for (const done of pending.splice(0)) done()
    },
    enumerating: () => pending.length > 0,
  }
}

/** Circuit breaker only: a call that waits on the stuck enumeration fails here instead of hanging the run. */
async function within<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const breaker = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`waited 5s for ${label}, it never settled`)), 5_000)
  })
  try {
    return await Promise.race([work, breaker])
  } finally {
    clearTimeout(timer)
  }
}

async function untilEnumerating(host: ReturnType<typeof slowHost>): Promise<void> {
  for (let turn = 0; turn < 100 && !host.enumerating(); turn++) await Promise.resolve()
  expect(host.enumerating()).toBe(true)
}

describe("live thread surface endpoint cache", () => {
  test("#given an enumeration slower than the cache window #when the next view follows right after it #then that view reuses it", async () => {
    // given
    const host = slowHost()
    const first = host.surface.listView({ offline: true })
    await untilEnumerating(host)
    host.advance(SLOW_ENUMERATION_MS)
    host.finishEnumeration()
    await first

    // when
    await host.surface.listView({ offline: true })

    // then
    expect(host.calls()).toBe(1)
  })

  test("#given an enumeration still running past the cache window #when a second caller asks for a view #then both share the one enumeration", async () => {
    // given
    const host = slowHost()
    const first = host.surface.listView({ offline: true })
    await untilEnumerating(host)
    host.advance(SLOW_ENUMERATION_MS)

    // when
    const second = host.surface.listView({ offline: true })
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    host.finishEnumeration()
    await Promise.all([first, second])

    // then
    expect(host.calls()).toBe(1)
  })

  test("#given a finished enumeration #when a full cache window passes after it finished #then the next view enumerates again", async () => {
    // given
    const host = slowHost()
    const first = host.surface.listView({ offline: true })
    await untilEnumerating(host)
    host.finishEnumeration()
    await first

    // when
    host.advance(HOST_ENDPOINTS_CACHE_TTL_MS)
    await host.surface.listView({ offline: true })

    // then
    expect(host.calls()).toBe(2)
  })

  test("#given an enumeration that never settles #when the clock moves far past any bound #then the next view starts a fresh one and the stuck answer is never reused", async () => {
    // given (#13009 item 1)
    const host = slowHost([{ socket: "/tmp/omo-enum-cache-stale.sock", reachable: false, session_paths: [] }])
    const stuck = host.surface.listView({ offline: true })
    await untilEnumerating(host)
    try {
      // when
      host.advance(10 * 60_000)
      const fresh = await within(host.surface.listView({ offline: true }), "a view behind a stuck enumeration")

      // then
      expect(host.calls()).toBe(2)
      expect(fresh.hosts.map((entry) => entry.socket)).toEqual(["/tmp/omo-enum-cache-missing.sock"])
    } finally {
      host.finishEnumeration()
      await stuck
    }
    const after = await host.surface.listView({ offline: true })
    expect(host.calls()).toBe(2)
    expect(after.hosts.map((entry) => entry.socket)).toEqual(["/tmp/omo-enum-cache-missing.sock"])
  })

  test("#given an enumeration that has not answered #when a caller arrives just before and then at its deadline #then the first shares it and the second starts a fresh one", async () => {
    // given (#13009 item 1, the bound itself)
    const host = slowHost()
    const stuck = host.surface.listView({ offline: true })
    await untilEnumerating(host)
    try {
      // when
      host.advance(HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS - 1)
      const sharing = host.surface.listView({ offline: true })
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      const sharedCalls = host.calls()
      host.advance(1)
      await within(host.surface.listView({ offline: true }), "a view at the enumeration deadline")

      // then
      expect(sharedCalls).toBe(1)
      expect(host.calls()).toBe(2)
      host.finishEnumeration()
      await sharing
    } finally {
      host.finishEnumeration()
      await stuck
    }
  })

  test.each(["rpc_host", "tui"] as const)(
    "#given a slow enumeration in flight #when a send lists a published %s owner by durable id #then it answers without waiting for the enumeration",
    async (kind) => {
      // given (#13009 item 2)
      const host = slowHost()
      const view = host.surface.listView({ offline: true })
      await untilEnumerating(host)
      try {
        // when
        const target = await within(
          host.surface.listTarget("durable-13009", {
            kind,
            socket: "/tmp/omo-enum-cache-owner.sock",
          }),
          "listTarget behind a running enumeration",
        )

        // then
        expect(host.calls()).toBe(1)
        expect(target.sessions).toEqual([])
        expect(target.hosts.map((entry) => [entry.socket, entry.alive])).toEqual([
          ["/tmp/omo-enum-cache-owner.sock", false],
        ])
      } finally {
        host.finishEnumeration()
        await view
      }
    },
  )

  describe("one enumeration shared by every surface of the process (#12989)", () => {
    function sharedHost(enumerations: Map<string, never>, agentDir: string, gate?: Promise<void>) {
      const counter = { calls: 0 }
      let clock = 1_000
      const surface = createLiveThreadSurface(
        {} as never,
        {
          env: { SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock", OMO_CODING_AGENT_DIR: agentDir },
          exists: () => false,
          registry: async () => [],
          now: () => clock,
          monotonic: () => clock,
          enumerations,
          statusAll: async (): Promise<readonly HostEndpointReport[]> => {
            counter.calls += 1
            if (gate !== undefined && counter.calls === 1) await gate
            return []
          },
        } as never,
      )
      return {
        surface,
        counter,
        advance: (ms: number) => {
          clock += ms
        },
      }
    }

    test("#given two sessions' surfaces over one agent dir #when both list inside the cache window #then the engine is asked once", async () => {
      // given
      const enumerations = new Map<string, never>()
      const first = sharedHost(enumerations, "/tmp/omo-enum-shared-a")
      const second = sharedHost(enumerations, "/tmp/omo-enum-shared-a")

      // when
      await first.surface.listView({ offline: true })
      await second.surface.listView({ offline: true })

      // then
      expect(first.counter.calls + second.counter.calls).toBe(1)
    })

    test("#given surfaces over two different agent dirs #when both list inside the cache window #then each agent dir is enumerated on its own", async () => {
      // given
      const enumerations = new Map<string, never>()
      const first = sharedHost(enumerations, "/tmp/omo-enum-shared-a")
      const second = sharedHost(enumerations, "/tmp/omo-enum-shared-b")

      // when
      await first.surface.listView({ offline: true })
      await second.surface.listView({ offline: true })

      // then
      expect([first.counter.calls, second.counter.calls]).toEqual([1, 1])
    })

    test("#given one session's enumeration stuck past its deadline #when another session of the process lists #then it starts a fresh enumeration instead of waiting", async () => {
      // given
      const enumerations = new Map<string, never>()
      let release: () => void = () => {}
      const gate = new Promise<void>((done) => {
        release = done
      })
      const stuck = sharedHost(enumerations, "/tmp/omo-enum-shared-a", gate)
      const pending = stuck.surface.listView({ offline: true })
      for (let turn = 0; turn < 100 && stuck.counter.calls === 0; turn++) await Promise.resolve()
      expect(stuck.counter.calls).toBe(1)
      try {
        // when
        const other = sharedHost(enumerations, "/tmp/omo-enum-shared-a")
        other.advance(HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS)
        await within(other.surface.listView({ offline: true }), "a second session behind a stuck shared enumeration")

        // then
        expect(other.counter.calls).toBe(1)
      } finally {
        release()
        await pending
      }
    })
  })

  describe("review follow-ups of #13231 and #13236", () => {
    test("#given an enumeration still running #when only the wall clock jumps forward past the deadline #then the next caller shares it instead of starting a second one", async () => {
      // given (L1: the deadline is timed on the monotonic clock, so a wall-clock jump is not elapsed time)
      let wall = 1_000
      let calls = 0
      const pending: Array<() => void> = []
      const surface = createLiveThreadSurface(
        {} as never,
        {
          env: { SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock" },
          exists: () => false,
          registry: async () => [],
          now: () => wall,
          monotonic: () => 1_000,
          statusAll: async (): Promise<readonly HostEndpointReport[]> => {
            calls += 1
            if (calls === 1) await new Promise<void>((done) => pending.push(done))
            return []
          },
        } as never,
      )
      const first = surface.listView({ offline: true })
      for (let turn = 0; turn < 100 && pending.length === 0; turn++) await Promise.resolve()
      expect(pending).toHaveLength(1)

      // when
      wall += 10 * 60_000
      const second = surface.listView({ offline: true })
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      const callsAfterJump = calls
      for (const done of pending.splice(0)) done()
      await Promise.all([first, second])

      // then
      expect(callsAfterJump).toBe(1)
    })

    test("#given an abandoned enumeration that answers after a newer one #when its late answer names a socket the newer one recorded as another kind #then the newer kind stays and the old caller still gets its list", async () => {
      // given (L2)
      const socket = "/tmp/omo-enum-kind-owner.sock"
      let clock = 1_000
      let calls = 0
      const secretReads: string[] = []
      let releaseOld: () => void = () => {}
      const surface = createLiveThreadSurface(
        {} as never,
        {
          env: { SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock" },
          exists: (path: string) => path === socket,
          registry: async () => [],
          now: () => clock,
          monotonic: () => clock,
          readSecret: (path: string) => {
            secretReads.push(path)
            throw new Error("no secret in this test")
          },
          statusAll: async (): Promise<readonly HostEndpointReport[]> => {
            calls += 1
            if (calls === 1) {
              await new Promise<void>((done) => {
                releaseOld = done
              })
              return [{ socket, reachable: false, session_paths: [], endpoint_kind: "rpc_host" }]
            }
            return [{ socket, reachable: false, session_paths: [], endpoint_kind: "tui" }]
          },
        } as never,
      )
      const old = surface.listView({ offline: true })
      for (let turn = 0; turn < 100 && calls === 0; turn++) await Promise.resolve()
      clock += HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS
      await within(surface.listView({ offline: true }), "the view that replaced the abandoned enumeration")

      // when
      releaseOld()
      const late = await old
      secretReads.length = 0
      await surface
        .endpoint(socket)
        .getState("probe")
        .catch(() => undefined)

      // then
      expect(late.hosts.map((host) => [host.socket, host.endpoint_kind])).toContainEqual([socket, "rpc_host"])
      expect(secretReads).toEqual([socket])
    })

    test("#given one surface waiting on an abandoned enumeration and another surface that ran the newer one #when the late answer names a socket the newer one recorded as another kind #then the waiting surface dials by the newer kind", async () => {
      // given (#13236 review L1: the kinds map is per surface, the enumeration is shared by the process)
      const socket = "/tmp/omo-enum-kind-two-surfaces.sock"
      const enumerations = new Map<string, never>()
      let clock = 1_000
      let calls = 0
      let releaseOld: () => void = () => {}
      const statusAll = async (): Promise<readonly HostEndpointReport[]> => {
        calls += 1
        if (calls === 1) {
          await new Promise<void>((done) => {
            releaseOld = done
          })
          return [{ socket, reachable: false, session_paths: [], endpoint_kind: "rpc_host" }]
        }
        return [{ socket, reachable: false, session_paths: [], endpoint_kind: "tui" }]
      }
      const surfaceOf = (secretReads: string[]) =>
        createLiveThreadSurface(
          {} as never,
          {
            env: { SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock" },
            exists: (path: string) => path === socket,
            registry: async () => [],
            now: () => clock,
            monotonic: () => clock,
            enumerations,
            readSecret: (path: string) => {
              secretReads.push(path)
              throw new Error("no secret in this test")
            },
            statusAll,
          } as never,
        )
      const waitingReads: string[] = []
      const waiting = surfaceOf(waitingReads)
      const old = waiting.listView({ offline: true })
      for (let turn = 0; turn < 100 && calls === 0; turn++) await Promise.resolve()
      clock += HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS
      await within(surfaceOf([]).listView({ offline: true }), "the other surface's newer enumeration")

      // when
      releaseOld()
      await old
      waitingReads.length = 0
      await waiting
        .endpoint(socket)
        .getState("probe")
        .catch(() => undefined)

      // then
      expect(waitingReads).toEqual([socket])
    })

    test("#given a surface whose env moves to another agent dir between calls #when it lists again #then the new agent dir is enumerated under its own key and the old entry keeps the old answer", async () => {
      // given (L3)
      const enumerations = new Map<string, never>()
      const env: Record<string, string> = {
        SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock",
        OMO_CODING_AGENT_DIR: "/tmp/omo-enum-env-a",
      }
      let calls = 0
      const surface = createLiveThreadSurface(
        {} as never,
        {
          env,
          exists: () => false,
          registry: async () => [],
          now: () => 1_000,
          monotonic: () => 1_000,
          enumerations,
          statusAll: async (): Promise<readonly HostEndpointReport[]> => {
            calls += 1
            return []
          },
        } as never,
      )
      await surface.listView({ offline: true })

      // when
      env.OMO_CODING_AGENT_DIR = "/tmp/omo-enum-env-b"
      await surface.listView({ offline: true })

      // then
      expect(calls).toBe(2)
      // the key names the resolved agent dir (a drive-letter path on win32), so compare against the resolved form
      const agentDirs = [...enumerations.keys()].map((key) => (JSON.parse(key) as readonly string[])[0])
      expect(agentDirs.sort()).toEqual([resolve("/tmp/omo-enum-env-a"), resolve("/tmp/omo-enum-env-b")])
    })

    test("#given surfaces over one shared map #when they list #then the same agent dir and legacy socket share one entry and another agent dir gets its own", async () => {
      // given (L4 after #13452: no engine runs by default, so the key is the agent dir whose registry is read and the
      // legacy socket merged into it; the engine an env would launch no longer changes the answer)
      const enumerations = new Map<string, never>()
      const surfaceFor = (agentDir: string, engine: string) =>
        createLiveThreadSurface(
          {} as never,
          {
            env: {
              SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock",
              OMO_CODING_AGENT_DIR: agentDir,
              SENPI_BIN: engine,
            },
            exists: () => false,
            registry: async () => [],
            now: () => 1_000,
            monotonic: () => 1_000,
            enumerations,
          } as never,
        )

      // when
      await within(surfaceFor("/tmp/omo-enum-a", "/bin/true").listView({ offline: true }), "a view of agent dir a")
      await within(
        surfaceFor("/tmp/omo-enum-a", "/bin/false").listView({ offline: true }),
        "a second view of agent dir a",
      )
      const shared = enumerations.size
      await within(surfaceFor("/tmp/omo-enum-b", "/bin/true").listView({ offline: true }), "a view of agent dir b")

      // then
      expect([shared, enumerations.size]).toEqual([1, 2])
    })

    test("#given expired agent-dir enumerations in a shared map #when a fresh enumeration runs #then expired entries are swept instead of accumulating", async () => {
      const enumerations = new Map<string, never>()
      let clock = 1_000
      const listDir = async (agentDir: string) => {
        const surface = createLiveThreadSurface(
          {} as never,
          {
            env: { SENPI_RPC_SOCKET: "/tmp/omo-enum-cache-missing.sock", OMO_CODING_AGENT_DIR: agentDir },
            exists: () => false,
            registry: async () => [],
            now: () => clock,
            monotonic: () => clock,
            enumerations,
            statusAll: async (): Promise<readonly HostEndpointReport[]> => [],
          } as never,
        )
        await surface.listView({ offline: true })
      }
      for (let i = 0; i < 40; i++) await listDir(`/tmp/omo-enum-expired-${i}`)
      expect(enumerations.size).toBe(40)

      clock += HOST_ENDPOINTS_CACHE_TTL_MS + 1
      await listDir("/tmp/omo-enum-fresh")
      expect(enumerations.size).toBe(1)
    })

    test("#given a retired or dead TUI socket #when a later listing drops it and the path is later reused #then dialer caches prune retired sockets and re-probe the new TUI capabilities", async () => {
      const legacy = "/tmp/omo-prune-legacy.sock"
      const tuiSocket = "/tmp/t-0123456789abcdef.sock"
      const secret = Buffer.alloc(32, 1)
      let version = "1.0.0"
      let commands: string[] = ["list_sessions", "get_protocol_info"]
      let protocolProbes = 0
      let active: readonly {
        readonly socket: string
        readonly paths: readonly string[]
        readonly claimDirs: readonly string[]
        readonly kind: "tui" | "rpc_host"
        readonly verdict: Record<string, never>
      }[] = [{ socket: tuiSocket, paths: [], claimDirs: [], kind: "tui", verdict: {} }]

      const fakeConnect = () => {
        const socket = new EventEmitter() as EventEmitter & {
          write: (chunk: Uint8Array | string) => boolean
          destroy: () => void
          end: () => void
        }
        let buf = ""
        let authed = false
        socket.write = (chunk: Uint8Array | string) => {
          if (!authed && chunk instanceof Uint8Array && chunk.byteLength === secret.byteLength) {
            authed = true
            return true
          }
          buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
          for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
            const line = buf.slice(0, nl)
            buf = buf.slice(nl + 1)
            if (!line.trim()) continue
            const req = JSON.parse(line) as { id?: string; type: string }
            if (req.type === "get_protocol_info") {
              protocolProbes += 1
              queueMicrotask(() =>
                socket.emit(
                  "data",
                  Buffer.from(
                    JSON.stringify({
                      type: "response",
                      id: req.id,
                      command: req.type,
                      success: true,
                      data: { engineVersion: version, commands },
                    }) + "\n",
                  ),
                ),
              )
            } else if (req.type === "list_sessions") {
              queueMicrotask(() =>
                socket.emit(
                  "data",
                  Buffer.from(
                    JSON.stringify({
                      type: "response",
                      id: req.id,
                      command: req.type,
                      success: true,
                      data: {
                        sessions: [{ sessionId: "s-1", durableSessionId: "d-1", status: "idle", activity: "idle" }],
                      },
                    }) + "\n",
                  ),
                ),
              )
            }
          }
          return true
        }
        socket.destroy = () => undefined
        socket.end = () => undefined
        queueMicrotask(() => socket.emit("connect"))
        return socket as never
      }

      const dialer = createSurfaceDialer({
        connect: fakeConnect,
        legacy,
        env: {},
        exists: (path) => path === tuiSocket,
        platform: "linux",
        readSecret: () => secret,
        keyRoot: undefined,
      })
      const lister = createEndpointLister(dialer, async () => active, {
        now: () => 1_000,
        readSecret: () => secret,
        reportTuiFailure: () => undefined,
      })

      dialer.kinds.set(resolve(tuiSocket), "tui")
      const first = await lister.listView({ offline: true })
      expect(first.sessions[0]).toMatchObject({ engine_version: "1.0.0" })
      expect(protocolProbes).toBe(1)

      // TUI socket retires and disappears from enumeration.
      active = []
      await lister.listView({ offline: true })
      expect(dialer.kinds.has(resolve(tuiSocket))).toBe(false)
      expect(dialer.tuiVersions.has(resolve(tuiSocket))).toBe(false)

      // A newer TUI process reuses the socket path with updated version and commands.
      version = "2.0.0"
      commands = ["list_sessions", "get_protocol_info", "set_session_name"]
      active = [{ socket: tuiSocket, paths: [], claimDirs: [], kind: "tui", verdict: {} }]
      const second = await lister.listView({ offline: true })
      expect(protocolProbes).toBe(2)
      expect(second.sessions[0]).toMatchObject({ engine_version: "2.0.0" })
      expect(second.sessions[0]?.controls).toContain("rename")
    })
  })
})

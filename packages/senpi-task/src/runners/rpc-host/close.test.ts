import { afterEach, describe, expect, test } from "bun:test"

import { cancelHarness, eventsOf } from "../../lifecycle/__fixtures__/host-session-cancel-harness"
import { cleanupProjects } from "../../lifecycle/__fixtures__/lifecycle-fakes"
import type { HostSessionIdentity } from "../../state"
import { closeHostSession, type HostSessionCloseChannel } from "./close"

const IDENTITY: HostSessionIdentity = {
  socket: "/tmp/dh-fake/rpc.sock",
  routing_id: "routing-1",
  session_path: "/tmp/dh-fake/sessions/child.jsonl",
  instance_id: "instance-1",
}

type FakeChannel = HostSessionCloseChannel & { readonly calls: string[] }

function fakeChannel(fail?: "open" | "close"): FakeChannel {
  const calls: string[] = []
  return {
    calls,
    open: (input) => {
      calls.push(`open:${input.sessionPath}:${input.cwd}`)
      return fail === "open" ? Promise.reject(new Error("no such session")) : Promise.resolve({})
    },
    send: (command) => {
      calls.push(`send:${command.type}`)
      return Promise.resolve()
    },
    close: () => {
      calls.push("close_session")
      return fail === "close" ? Promise.reject(new Error("host gone")) : Promise.resolve(true)
    },
    detach: () => {
      calls.push("detach")
      return Promise.resolve()
    },
  }
}

describe("the single host-session close writer", () => {
  test("#given a superseded close #when its attach finishes late #then it detaches without aborting the new run", async () => {
    // given
    const channel = fakeChannel()
    const obsolete = new AbortController()
    const attach = Promise.withResolvers<void>()
    const closing = closeHostSession(
      { hostSession: IDENTITY, canSend: () => !obsolete.signal.aborted },
      { createChannel: () => ({ ...channel, open: () => attach.promise }) },
    )

    // when
    obsolete.abort()
    attach.resolve()

    // then
    expect(await closing).toBe("unreachable")
    expect(channel.calls).toEqual(["detach"])
  })

  test("#given a connection that lost its routing id #when close answers false #then the session has not been confirmed closed", async () => {
    // given
    const channel = fakeChannel()

    // when
    const outcome = await closeHostSession(
      { hostSession: IDENTITY },
      { createChannel: () => ({ ...channel, close: async () => false }) },
    )

    // then
    expect(outcome).toBe("unreachable")
    expect(channel.calls.at(-1)).toBe("detach")
  })

  test("#given a session the daemon still holds #when it is closed #then the turn is aborted and close_session is issued on the recorded path", async () => {
    // given
    const channel = fakeChannel()

    // when
    const outcome = await closeHostSession({ hostSession: IDENTITY, cwd: "/repo" }, { createChannel: () => channel })

    // then
    expect(outcome).toBe("closed")
    expect(channel.calls).toEqual([`open:${IDENTITY.session_path}:/repo`, "send:abort", "close_session"])
  })

  test("#given a daemon that will not open the session #when it is closed #then the connection is dropped and nothing is aborted", async () => {
    // given
    const channel = fakeChannel("open")

    // when
    const outcome = await closeHostSession({ hostSession: IDENTITY }, { createChannel: () => channel })

    // then
    expect(outcome).toBe("unreachable")
    expect(channel.calls.filter((call) => call.startsWith("send:"))).toEqual([])
    expect(channel.calls.at(-1)).toBe("detach")
  })

  test("#given a daemon that dies during close_session #when it is closed #then the caller learns it is unreachable instead of throwing", async () => {
    // given
    const channel = fakeChannel("close")

    // when
    const outcome = await closeHostSession({ hostSession: IDENTITY }, { createChannel: () => channel })

    // then
    expect(outcome).toBe("unreachable")
    expect(channel.calls).toContain("send:abort")
  })
})

describe("the lifecycle's authority to send to a host session", () => {
  afterEach(cleanupProjects)

  for (const at of ["open", "abort"] as const) {
    test(`#given an ${at} in progress #when authority changes #then the old attachment issues no more commands (#17202)`, async () => {
      // given
      const taskId = "st_0e000008"
      const channel = fakeChannel()
      const harness = cancelHarness({
        taskId,
        deps: {
          hostSessionClose: async (request) => {
            const outcome = await closeHostSession(request, {
              createChannel: () => ({
                ...channel,
                open: async () => {
                  if (at === "open") harness.lifecycle.dispose?.()
                },
                send: async (command) => {
                  await channel.send(command)
                  if (at === "abort") harness.store.mutate(taskId, (record) => ({ ...record, residency_claim: "new" }))
                },
              }),
            })
            if (outcome !== "closed") throw new Error("unconfirmed close")
          },
        },
      })
      harness.fixture.daemon.hold(harness.record.host_session?.session_path ?? "missing session")

      // when
      const outcome = await harness.engine.cancelTask(taskId)

      // then
      expect(channel.calls).toEqual(at === "open" ? ["detach"] : ["send:abort", "detach"])
      expect(outcome.kind).toBe("cancel_pending")
      expect(harness.store.load(taskId)?.status).toBe("running")
      expect(eventsOf(harness, "host_session_closed")).toEqual([])
      expect(eventsOf(harness, "destroyed")).toEqual([])
    })
  }
})

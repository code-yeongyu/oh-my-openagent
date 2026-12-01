import { afterEach, describe, expect, test } from "bun:test"

import { withContractHost } from "../../senpi-task/src/runners/rpc-host/testing/contract-host"
import { cleanup, startOwner } from "../../device-service-core/test/local-api/support.ts"
import { openRemote, type Remote, type RemoteFailure } from "../remote-sdk.ts"

// #14931: `openRemote()` is a full person client on its own device, as `omo remote` is: a session there is opened, sent
// to, read, attached and closed through this device's operator endpoint (here senpi-task's contract host, which names
// the session it opens dur-selected), loaded from the module's admin entry only when such a session is used. The device
// service (its conformance owner) never sees the session's verbs. The endpoint is this process's own, as an engine's is
// for a script it runs: the environment names it.
const SELF = "dev-self"
const ENDPOINT_ENV = ["OMO_CODING_AGENT_DIR", "SENPI_RPC_SOCKET", "SENPI_RPC_KEY_ROOT"] as const

const opened: Remote[] = []
const saved = Object.fromEntries(ENDPOINT_ENV.map((name) => [name, process.env[name]]))
afterEach(async () => {
  for (const remote of opened.splice(0)) remote.close()
  for (const name of ENDPOINT_ENV)
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  await cleanup()
})

const valueOf = async <T>(outcome: Promise<{ readonly kind: "ok"; readonly value: T } | RemoteFailure>): Promise<T> => {
  const settled = await outcome
  if (settled.kind !== "ok") throw new Error(`expected a value, got ${JSON.stringify(settled)}`)
  return settled.value
}

describe("omo-ai/remote on its own device (#14931)", () => {
  test("#given a session on the client's own device #when it opens, sends, reads, attaches and closes #then each verb runs on this device's engine, never through the device service", async () => {
    const owner = await startOwner()
    await withContractHost({}, async (host) => {
      process.env["OMO_CODING_AGENT_DIR"] = host.root
      process.env["SENPI_RPC_SOCKET"] = host.socket
      process.env["SENPI_RPC_KEY_ROOT"] = host.root
      const remote = openRemote({ stateDir: owner.stateDir })
      opened.push(remote)

      const session = await valueOf(remote.sessions.open({ device: SELF, workspace: host.root }))
      expect(String(session.thread)).toBe(`${SELF}/dur-selected`)
      expect(await valueOf(remote.sessions.send(session.thread, { text: "status?" }))).toMatchObject({
        thread: session.thread,
      })
      expect(await valueOf(remote.sessions.read(session.thread))).toHaveProperty("entries")
      const attached = await valueOf(remote.attach(session.thread))
      expect(attached.snapshot.state).toMatchObject({ isStreaming: false })
      await attached.detach()
      expect(await valueOf(remote.sessions.close(session.thread))).toMatchObject({ closed: true })

      const sent = host.frames.map(({ frame }) => frame["type"])
      // The engine saw each verb: the open, the send's prompt, the read, the attach's snapshot.
      expect(sent).toEqual(expect.arrayContaining(["open_session", "prompt", "get_messages", "get_snapshot"]))
      expect(owner.state.commands.map((rpc) => rpc["type"])).toEqual([])
    })
  })
})

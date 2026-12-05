import { describe, expect, test } from "bun:test"

import { createOmoSdk } from "."
import type { OmoSdkOptions } from "./options"
import { testOmoSdk } from "./sdk-root.test-support"

// Security ruling on the diagnostics process port (#14959): the port is part of the trusted base, so the guarantee is that
// no session-reachable path can supply one. The engine plugin provisions this entry (extension/omo-sdk.ts) to sessions;
// it assembles the root with no launcher-side cores, so a session's root has no diagnostics core and no process port.
const session = { kind: "session", session_id: "session-1" } as const

function spyPort() {
  const calls: string[] = []
  const process = {
    spawn: async (command: string) => {
      calls.push(`spawn ${command}`)
      return { exitCode: 0, stdout: "" }
    },
    signal: async (pid: number) => {
      calls.push(`signal ${pid}`)
    },
  }
  return { calls, process }
}

describe("the session-reachable SDK entry and the diagnostics process port", () => {
  test("#given a caller that passes cores to the entry a session reaches #when the root is built #then construction refuses it", () => {
    const options = { cores: { diagnostics: async () => ({}) } } as unknown as OmoSdkOptions
    expect(() => createOmoSdk(options)).toThrow(TypeError)
  })

  test("#given a session root and a process port smuggled into the public entry's options #when the root is built #then construction refuses it and the port is never reached", () => {
    const { calls, process } = spyPort()
    expect(() => createOmoSdk({ principal: session, ports: { process } } as unknown as OmoSdkOptions)).toThrow(
      TypeError,
    )
    expect(() => createOmoSdk({ ports: { process } } as unknown as OmoSdkOptions)).toThrow(TypeError)
    expect(calls).toEqual([])
  })

  test("#given a session root built with no launcher-side cores #when reapStaleEngines is called #then it is refused and no process is signalled", async () => {
    const sdk = testOmoSdk({ principal: session })
    expect(await sdk.diagnostics.reapStaleEngines({ pids: [4242] })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
  })
})

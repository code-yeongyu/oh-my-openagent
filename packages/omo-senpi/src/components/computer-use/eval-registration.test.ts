import { describe, expect, test } from "bun:test"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComputerEvalAdmission } from "./eval-binding"
import { bindingOf, HOST_CONTEXT, host, scope } from "./eval-binding.test-support"
import { registerComputerEval } from "./eval-registration"
import { hostLifecycleSource } from "./registration-support"

async function registered(
  admit: () => Promise<ComputerEvalAdmission> = async () => ({ release() {} }),
  whileRunning = () => {},
) {
  const pi = new FakeExtensionAPI()
  const binding = host()
  const seen: string[] = []
  let loads = 0
  const note = (name: string) => () => void seen.push(name)
  const registration = registerComputerEval({
    pi,
    host: binding,
    settings: resolveComputerSettings({}),
    admission: () => admit(),
    lifecycle: hostLifecycleSource(pi),
    async loadRuntime() {
      loads += 1
      const actual = await import("./runtime")
      return {
        ...actual,
        createComputerEvalRuntime: () => ({
          async dispatch(id: string) {
            seen.push(`dispatch ${id}`)
            whileRunning()
          },
          contextCompacted: note("compacted"),
          dropApps: note("apps dropped"),
          enginePid: () => undefined,
          close: async () => void seen.push("closed"),
        }),
      }
    },
  })
  await pi.dispatch("session_start", { type: "session_start" }, HOST_CONTEXT)
  return {
    pi,
    seen,
    loads: () => loads,
    command: registration.command,
    call: () => bindingOf(binding).dispatch({ action: "capabilities" }, scope().scope),
  }
}

describe("computer eval registration", () => {
  test("no tool is registered, and off before the first call loads and starts nothing", async () => {
    const { pi, seen, loads, command, call } = await registered()
    expect(pi.tools).toEqual([])
    await command("off")
    await expect(call()).rejects.toThrow("Computer use is off")
    expect([loads(), seen]).toEqual([0, []])
    await command("on")
    await call()
    expect(seen).toEqual(["dispatch cell-1"])
  })

  test("off and stop end the engine; only resume undoes a stop", async () => {
    const { pi, seen, command, call } = await registered()
    await call()
    await command("off")
    await command("on")
    await call()
    await command("stop")
    await command("on")
    await pi.dispatch("session_start", { type: "session_start" }, HOST_CONTEXT)
    await expect(call()).rejects.toThrow()
    await command("resume")
    await call()
    expect(seen).toEqual(["dispatch cell-1", "closed", "dispatch cell-1", "closed", "dispatch cell-1"])
  })

  test("only an accepted compaction drops what the caller saw", async () => {
    const { pi, seen, call } = await registered()
    await call()
    await pi.dispatch("session_compact", { type: "session_compact", accepted: false }, HOST_CONTEXT)
    expect(seen).toEqual(["dispatch cell-1"])
    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, HOST_CONTEXT)
    expect(seen).toEqual(["dispatch cell-1", "compacted"])
  })

  test("the end of the run ends the app handles, and the end of the session the engine", async () => {
    const { pi, seen, call } = await registered()
    await call()
    await pi.dispatch("agent_end", { type: "agent_end" }, HOST_CONTEXT)
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, HOST_CONTEXT)
    expect(seen).toEqual(["dispatch cell-1", "apps dropped", "closed"])
    await expect(call()).rejects.toThrow("host context is unavailable")
  })

  test("a refused admission ends the app handles", async () => {
    let refuse = false
    const { seen, call } = await registered(async () => {
      if (refuse) throw new Error("consent expired")
      return { release() {} }
    })
    await call()
    refuse = true
    await expect(call()).rejects.toThrow("consent expired")
    expect(seen).toEqual(["dispatch cell-1", "apps dropped"])
  })

  test("an admission that cannot be released is refused before anything runs", async () => {
    const { seen, loads, call } = await registered(
      async () => ({ signal: new AbortController().signal }) as ComputerEvalAdmission,
    )
    await expect(call()).rejects.toThrow("admission is malformed")
    expect([loads(), seen]).toEqual([0, []])
  })

  test("an admission taken back during a call, or before it, ends the app handles", async () => {
    const authority = new AbortController()
    const { seen, call } = await registered(
      async () => ({ signal: authority.signal, release() {} }),
      () => authority.abort(new Error("revoked")),
    )
    await call()
    expect(seen).toEqual(["dispatch cell-1", "apps dropped"])
    await expect(call()).rejects.toThrow("revoked")
    expect(seen).toEqual(["dispatch cell-1", "apps dropped", "apps dropped"])
  })
})

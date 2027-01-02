import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { StopLift } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"
import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComputerDiagnosis } from "./diagnosis"
import type { ComputerEvalAdmission } from "./eval-binding"
import { bindingOf, HOST_CONTEXT, host, scope } from "./eval-binding.test-support"
import type { EvalHost } from "./eval-engine"
import { evalSkillPath, registerComputerEval } from "./eval-registration"
import { hostLifecycleSource } from "./registration-support"

async function registered(
  admit: () => Promise<ComputerEvalAdmission> = async () => ({ release() {} }),
  whileRunning: (warnUser: (message: string) => void) => void = () => {},
  context: ComputerHostContext = HOST_CONTEXT,
  problems: ComputerDiagnosis["problems"] = [],
  lift: StopLift = "none",
) {
  const pi = new FakeExtensionAPI()
  const binding = host()
  const seen: string[] = []
  let loads = 0
  const note = (name: string) => () => void seen.push(name)
  const registration = registerComputerEval({
    env: {},
    pi,
    host: binding,
    settings: resolveComputerSettings({}),
    admission: () => admit(),
    lifecycle: hostLifecycleSource(pi),
    log: { warn: () => {} },
    async loadRuntime() {
      loads += 1
      const actual = await import("./runtime")
      return {
        ...actual,
        createComputerEvalRuntime: (_settings: unknown, { warnUser }: EvalHost) => ({
          async dispatch(id: string) {
            seen.push(`dispatch ${id}`)
            whileRunning(warnUser)
          },
          contextCompacted: note("compacted"),
          userMessage: async () => void seen.push("user wrote"),
          endWork: async () => void seen.push("work ended"),
          enginePid: () => undefined,
          diagnose: async () => ({ problems }),
          async liftStop() {
            seen.push("stop lifted")
            return lift
          },
          close: async () => void seen.push("closed"),
        }),
      }
    },
  })
  await pi.dispatch("session_start", { type: "session_start" }, context)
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

  // Senpi's --help prints the flags of every extension that has loaded, and this one is Senpi's own.
  test("the flag of Senpi's permission system is taken up only when a session starts", async () => {
    const pi = new FakeExtensionAPI()
    registerComputerEval({
      env: {},
      pi,
      host: host(),
      settings: resolveComputerSettings({}),
      admission: undefined,
      lifecycle: hostLifecycleSource(pi),
      log: { warn: () => {} },
      loadRuntime: () => import("./runtime"),
    })
    expect(pi.flags).toEqual([])
    await pi.dispatch("session_start", { type: "session_start" }, HOST_CONTEXT)
    expect(pi.flags.map(({ name }) => name)).toEqual(["permission"])
  })

  test("the skill comes from the package the bundle is in, and a package without it offers none", () => {
    const root = mkdtempSync(join(tmpdir(), "omo-computer-skill-package-"))
    try {
      const bundle = pathToFileURL(join(root, "extensions", "omo.js")).href
      expect(evalSkillPath(bundle)).toBeUndefined()
      const skill = join(root, "extensions", "computer-use", "SKILL.md")
      mkdirSync(dirname(skill), { recursive: true })
      writeFileSync(skill, "# packaged")
      expect(evalSkillPath(bundle)).toBe(skill)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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
    const calls = seen.filter((entry) => entry !== "stop lifted")
    expect(calls).toEqual(["dispatch cell-1", "closed", "dispatch cell-1", "closed", "dispatch cell-1"])
  })

  test("only /computer on takes back the stop of the stop key, and says what came of it", async () => {
    const answers = new Set<string>()
    for (const lift of ["none", "lifted", "stands"] as const) {
      const { pi, seen, command, call } = await registered(undefined, undefined, undefined, [], lift)
      await call()
      const input = { type: "input", text: "/computer on", source: "rpc", attribution: "agent" }
      await pi.dispatch("input", input, HOST_CONTEXT)
      for (const other of ["status", "off", "stop", "resume"]) await command(other)
      expect(seen).not.toContain("stop lifted")
      answers.add(await command("on"))
      expect(seen).toContain("stop lifted")
    }
    expect(answers.size).toBe(3)
  })

  test("the status says what is missing and where to change it, before any call; a switch asks for nothing", async () => {
    const problem = { code: "capture_denied", message: "No pictures.", action: "Open the pane." }
    const { loads, seen, command } = await registered(undefined, undefined, undefined, [
      { ...problem, settingsUrl: "x-apple:capture" },
      { code: "exec_denied", message: "No input.", action: "Change the rule." },
    ])
    for (const change of ["off", "on"]) expect(await command(change)).not.toContain(problem.message)
    expect(loads()).toBe(0)
    const status = await command("status")
    for (const text of [problem.message, problem.action, "x-apple:capture", "No input.", "Change the rule."]) {
      expect(status).toContain(text)
    }
    expect(seen).toEqual([])
  })

  test("only an accepted compaction drops what the caller saw", async () => {
    const { pi, seen, call } = await registered()
    await call()
    await pi.dispatch("session_compact", { type: "session_compact", accepted: false }, HOST_CONTEXT)
    expect(seen).toEqual(["dispatch cell-1"])
    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, HOST_CONTEXT)
    expect(seen).toEqual(["dispatch cell-1", "compacted"])
  })

  test.each([
    ["typed at the keyboard", "interactive", "user", ["user wrote"]],
    ["sent by a client", "rpc", "user", ["user wrote"]],
    ["sent by an extension", "extension", "agent", []],
    ["sent by a client for an agent", "rpc", "agent", []],
    ["delivered for another session", "session_control", "user", []],
  ])("a message %s", async (_name, source, attribution, told) => {
    const { pi, seen, call } = await registered()
    await pi.dispatch("input", { type: "input", text: "go on", source, attribution }, HOST_CONTEXT)
    expect(seen).toEqual([])
    await call()
    await pi.dispatch("input", { type: "input", text: "go on", source, attribution }, HOST_CONTEXT)
    expect(seen).toEqual(["dispatch cell-1", ...told])
  })

  test("the end of the run ends the work, and the end of the session the engine", async () => {
    const { pi, seen, call } = await registered()
    await call()
    await pi.dispatch("agent_end", { type: "agent_end" }, HOST_CONTEXT)
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, HOST_CONTEXT)
    expect(seen).toEqual(["dispatch cell-1", "work ended", "closed"])
    await expect(call()).rejects.toThrow("host context is unavailable")
  })

  test("a refused admission ends the work", async () => {
    let refuse = false
    const { seen, call } = await registered(async () => {
      if (refuse) throw new Error("consent expired")
      return { release() {} }
    })
    await call()
    refuse = true
    await expect(call()).rejects.toThrow("consent expired")
    expect(seen).toEqual(["dispatch cell-1", "work ended"])
  })

  test("an admission that cannot be released is refused before anything runs", async () => {
    const { seen, loads, call } = await registered(
      async () => ({ signal: new AbortController().signal }) as ComputerEvalAdmission,
    )
    await expect(call()).rejects.toThrow("admission is malformed")
    expect([loads(), seen]).toEqual([0, []])
  })

  test("an admission taken back during a call, or before it, ends the work", async () => {
    const authority = new AbortController()
    const { seen, call } = await registered(
      async () => ({ signal: authority.signal, release() {} }),
      () => authority.abort(new Error("revoked")),
    )
    await call()
    expect(seen).toEqual(["dispatch cell-1", "work ended"])
    await expect(call()).rejects.toThrow("revoked")
    expect(seen).toEqual(["dispatch cell-1", "work ended", "work ended"])
  })

  test("the user is told what no call can answer, also after the session's end", async () => {
    const told: string[] = []
    let warn = (_message: string) => {}
    const { pi, call } = await registered(undefined, (warnUser) => (warn = warnUser), {
      ...HOST_CONTEXT,
      ui: { notify: (message, level) => void told.push(`${level}: ${message}`) },
    })
    await call()
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, HOST_CONTEXT)
    warn("left")
    expect(told).toEqual(["warning: left"])
  })
})

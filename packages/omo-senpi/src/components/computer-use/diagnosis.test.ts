import { describe, expect, test } from "bun:test"
import {
  cancelled,
  type ChildEngine,
  type EngineFacts,
  EngineTransportError,
  type LaunchOptions,
  NOT_SENT,
} from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import type { ConsentDecisions } from "./consent-file"
import { diagnosisOf } from "./diagnosis"
import { askEngine } from "./engine-diagnosis"
import { createComputerEvalRuntime, type EvalHost } from "./eval-engine"
import { neverStopped } from "./eval-binding.test-support"
import { computerRules } from "./permission-rules"

const never = new AbortController().signal
const lifetimes = { cell: never, turn: never, kernel: never, context: never, session: never }
const DIAGNOSE = { action: "diagnose" }
const DISPLAYS = { action: "call", chain: [{ method: "displays" }] }

const HEALTHY: EngineFacts = {
  permissions: {},
  consentFault: null,
  hostFaults: [],
  deafness: null,
  isStopped: false,
}
const granted = { state: "Granted", settingsUrl: null, needsRelaunch: false } as const

interface Computer {
  readonly rules?: string
  readonly enginePath?: string | undefined
  readonly context?: EvalHost["context"]
  readonly probed?: () => Promise<EngineFacts>
  readonly running?: (signal: AbortSignal | undefined) => Promise<EngineFacts>
}

/** The runtime over an engine that says `probed` before it is started for a call and `running` after that. */
function computer({ rules = "computer=allow", ...options }: Computer) {
  const probes: Pick<LaunchOptions, "command" | "env">[] = []
  const handed: ConsentDecisions["permissions"][] = []
  const events: string[] = []
  let exit = async (): Promise<undefined> => undefined
  const context = () => ({ hasUI: true, ui: { confirm: async () => events.push("asked") > 0 } }) as never
  const launch = async (): Promise<ChildEngine> => {
    events.push("started")
    const exited = Promise.withResolvers<undefined>()
    exit = () => {
      exited.resolve(undefined)
      return exited.promise
    }
    return {
      backend: "child",
      pid: 1,
      exited: exited.promise,
      request: async () => [],
      appInFront: async () => undefined,
      isStopped: async () => false,
      grantForeground: async () => {},
      userMessage: async () => {},
      releaseDesktop: async () => {},
      close: async () => void (await exit()),
      diagnose: options.running ?? (async () => HEALTHY),
      liftStop: neverStopped,
    }
  }
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings("enginePath" in options ? {} : { enginePath: "/engine" }),
    {
      model: () => undefined,
      warnUser: () => {},
      log: { warn: () => {} },
      permissions: { getFlag: () => rules },
      context: options.context ?? context,
    },
    launch,
    async ({ permissions }) => {
      handed.push(permissions)
      return {
        env: { OMO_COMPUTER_CONSENT_FILE: "/consent.json" },
        update: async () => {},
        remove: async () => void events.push("consent removed"),
      }
    },
    {
      async diagnose({ command, env }) {
        probes.push({ command, env })
        return (options.probed ?? (async () => HEALTHY))()
      },
      liftStop: () => Promise.reject(new Error("a diagnosis takes no stop back")),
    },
  )
  const diagnose = async () => (await runtime.diagnose(never)).problems
  return {
    runtime,
    probes,
    handed,
    events,
    exit: () => exit(),
    diagnose,
    codes: async () => (await diagnose()).map(({ code }) => code),
  }
}

const lacking = (facts: Partial<EngineFacts>) => computer({ probed: async () => ({ ...HEALTHY, ...facts }) })

describe("what computer use lacks", () => {
  test("a computer that lacks nothing has no problem, and nobody is asked or changed", async () => {
    const { runtime, probes, handed, events } = computer({ rules: "computer=ask" })
    const answer = await runtime.dispatch("k", DIAGNOSE, never, lifetimes)
    expect(answer).toMatchObject({ value: { problems: [] }, toolCallId: "k", stop: null, auditIds: [] })
    expect(probes).toMatchObject([{ command: "/engine", env: { OMO_COMPUTER_CONSENT_FILE: "/consent.json" } }])
    // The rules as they are: a diagnosis is no question to the user, and no answer of theirs counts for it.
    expect(handed).toEqual([{ read: "ask", exec: "ask" }])
    expect(events).toEqual(["consent removed"])
    expect(runtime.enginePid()).toBeUndefined()
  })

  test("the user's answer for this run does not hide what the rules say", async () => {
    const { runtime, handed, events, exit, codes } = computer({ rules: "computer=ask" })
    await runtime.dispatch("k", DISPLAYS, never, lifetimes)
    expect(events).toEqual(["asked", "started"])
    await exit()
    await runtime.dispatch("k", DIAGNOSE, never, lifetimes)
    expect(handed.at(0)?.read).toBe("allow")
    expect(handed.at(-1)).toEqual({ read: "ask", exec: "ask" })
    expect(await codes()).toEqual([])
  })

  test("the engine that runs is asked in place of another one", async () => {
    const { runtime, probes, codes } = computer({
      running: async () => ({ ...HEALTHY, deafness: "listener-parked", isStopped: true }),
    })
    await runtime.dispatch("k", DISPLAYS, never, lifetimes)
    expect(await codes()).toEqual(["stop_key_pressed", "listener-parked"])
    expect(probes).toEqual([])
  })

  test.each([
    ["accessibility", "Accessibility"],
    ["input", "Accessibility"],
    ["capture", "Screen Recording"],
  ])("a missing %s permission names its pane in System Settings", async (name, pane) => {
    const settingsUrl = `x-apple.systempreferences:${name}`
    const denied = { state: "Denied", settingsUrl, needsRelaunch: name === "capture" } as const
    const [problem, ...others] = await lacking({ permissions: { [name]: denied } }).diagnose()
    expect(others).toEqual([])
    expect(problem).toMatchObject({ code: `${name}_denied`, settingsUrl })
    expect(problem?.action).toContain(`Privacy & Security > ${pane}`)
  })

  test("a permission macOS says nothing about is told apart, and one given too late needs a new start", async () => {
    const unread = { ...granted, state: "Unknown" } as const
    const late = { ...granted, needsRelaunch: true }
    const { codes } = lacking({ permissions: { accessibility: unread, capture: late, input: granted } })
    expect(await codes()).toEqual(["accessibility_unknown", "capture_needs_relaunch"])
  })

  test.each([
    { consentFault: "tampered" },
    { consentFault: "no_runtime_directory" },
    { hostFaults: ["capture_helper_missing"] },
    { hostFaults: ["presence_helper_missing"] },
    { hostFaults: ["ax_answers_application"] },
    { deafness: "secure-input-active" },
    { deafness: "unknown" },
    // An engine of another release may know a fault this host does not.
    { consentFault: "eaten_by_the_dog" },
    { hostFaults: ["toString"] },
  ])("a fault of the engine's computer is said once with what to do: %j", async (facts) => {
    const [problem, ...others] = await lacking(facts).diagnose()
    expect(others).toEqual([])
    const code = Object.values(facts).flat()[0]
    expect(problem?.code).toBe(code === "unknown" ? "stop_key_unheard" : code)
    expect(problem?.message).toEqual(expect.any(String))
    expect(problem?.action).toEqual(expect.any(String))
  })

  test.each([
    ["computer:read=deny", "read_denied", "computer:read"],
    ["computer:read=allow,computer:exec=deny", "exec_denied", "computer:exec"],
  ])("the rule %s is named with the file it is in", async (rules, code, rule) => {
    expect(await computer({ rules }).codes()).toEqual([code])
    const settingsFile = "/agent-home/settings.json"
    const denied = computerRules({ getFlag: () => rules })
    const { problems } = diagnosisOf({ rules: denied, canAsk: true, settingsFile }, { facts: HEALTHY })
    expect(problems[0]?.action).toContain(rule)
    expect(problems[0]?.action).toContain(settingsFile)
  })

  test("a rule that asks is a problem only where nobody can be asked", async () => {
    const rules = "computer:read=allow,computer:exec=ask"
    expect(await computer({ rules }).codes()).toEqual([])
    const headless = computer({ rules, context: () => ({ hasUI: false }) as never })
    const [problem, ...others] = await headless.diagnose()
    expect(others).toEqual([])
    expect(problem).toMatchObject({ code: "exec_cannot_be_asked", action: expect.stringContaining("--permission") })
  })

  test("an engine that is missing or refused is the problem, in its own words", async () => {
    const unconfigured = await computer({ enginePath: undefined }).diagnose()
    expect(unconfigured.map(({ code }) => code)).toEqual(["COMPUTER_ENGINE_UNAVAILABLE"])
    // The shape the locator of the installed package refuses with.
    const refusal = { code: "wrong-architecture", message: "omo-computer-presence-helper is built for x64." }
    const refused = computer({ probed: async () => Promise.reject(Object.assign(new Error(refusal.message), refusal)) })
    expect(await refused.diagnose()).toMatchObject([refusal])
    expect(refused.events).toEqual(["consent removed"])
  })

  test("the engine of the computer tool in engine_path is named with the setting", async () => {
    const other = new EngineTransportError("COMPUTER_ENGINE_INCOMPATIBLE", "another protocol", NOT_SENT)
    const [problem] = await computer({ probed: async () => Promise.reject(other) }).diagnose()
    expect(problem?.code).toBe("COMPUTER_ENGINE_INCOMPATIBLE")
    expect(problem?.message).toContain("computer.engine_path")
  })

  test("an engine that is still in another call when the time is up is called busy", async () => {
    const running = { diagnose: async (signal?: AbortSignal) => Promise.reject(cancelled(signal, NOT_SENT)) }
    const answer = await askEngine(never, running, async () => HEALTHY, AbortSignal.abort())
    expect(answer).toMatchObject({ refusal: { code: "engine_busy" } })
  })

  test("a defect is no diagnosis", async () => {
    const broken = computer({ probed: async () => Promise.reject(new TypeError("undefined is no object")) })
    await expect(broken.diagnose()).rejects.toThrow("undefined is no object")
  })

  test("a cancelled cell gets a cancel, not a diagnosis", async () => {
    const cell = new AbortController()
    const { runtime } = computer({
      probed: async () => {
        cell.abort()
        throw cancelled(cell.signal, NOT_SENT)
      },
    })
    expect(await runtime.dispatch("k", DIAGNOSE, cell.signal, lifetimes)).toMatchObject({
      failure: { code: "COMPUTER_CANCELLED" },
    })
  })
})

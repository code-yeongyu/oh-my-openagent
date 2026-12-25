/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"
import type { ChildFactory } from "@oh-my-opencode/senpi-desktop-service"
import { FAKE_ENGINE_PATH } from "@oh-my-opencode/senpi-desktop-service/testing"

import type { ComponentContext, ComponentLogger } from "../../extension/types"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { COMPUTER_UNAVAILABLE_MESSAGE, createComputerUseComponent } from "./index"
import { remainingTestTime } from "../../../../../test-support/test-deadline"

const RECEIVED = "recv "
class HostApi extends FakeExtensionAPI {
  active: string[] = ["read", "bash"]
  readonly executed: string[] = []

  getActiveTools(): string[] {
    return [...this.active]
  }

  setActiveTools(names: string[]): void {
    this.active = [...names]
  }

  async executeTool(toolName: string): Promise<unknown> {
    this.executed.push(toolName)
    return { content: [] }
  }
}

type TestBinding = {
  name: string
  dispatch(input: unknown, scope: unknown): Promise<unknown>
  javascript?: unknown
  python?: unknown
}
class EvalBindingHost extends HostApi {
  readonly bindings: TestBinding[] = []
  admission: { error?: string; releases: number; calls: Array<{ name: string; input: unknown; scope: unknown }> } = {
    releases: 0,
    calls: [],
  }
  registerEvalBinding(binding: TestBinding): void {
    this.bindings.push(binding)
  }
  getEvalBindings(): readonly { name: string }[] {
    return this.bindings.map((binding) => ({ name: binding.name }))
  }
  dispatchEvalBinding(name: string, input: unknown, scope: unknown): Promise<unknown> {
    const binding = this.bindings.find((entry) => entry.name === name)
    return binding?.dispatch(input, scope) ?? Promise.reject(new Error(`unknown binding ${name}`))
  }
}

interface EngineLog {
  readonly factory: ChildFactory
  readonly methods: string[]
  nth(method: string, n: number): Promise<void>
}

/** A host that already loaded a skill named `computer-use` before extensions contributed theirs. */
class UserSkillHost extends HostApi {
  constructor(readonly userSkillPath: string) {
    super()
  }

  getCommands() {
    return [{ name: "skill:computer-use", source: "skill", sourceInfo: { path: this.userSkillPath, scope: "user" } }]
  }
}

const children: ChildProcessWithoutNullStreams[] = []
const tempDirs: string[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A HOME whose `~/.omo/omo.jsonc` holds `config`, so the component never reads the real user config. */
function homeWith(config: Record<string, unknown> = {}): string {
  const home = mkdtempSync(join(tmpdir(), "omo-computer-use-home-"))
  tempDirs.push(home)
  mkdirSync(join(home, ".omo"), { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), JSON.stringify(config))
  return home
}

function contributedSkillPaths(results: unknown[]): string[] {
  return results.flatMap((result) => (result as { skillPaths?: string[] } | undefined)?.skillPaths ?? [])
}

function fakeEngine(): EngineLog {
  const methods: string[] = []
  const waiters: Array<{ method: string; n: number; resolve: () => void }> = []
  const factory: ChildFactory = () => {
    const child = spawn(process.execPath, [FAKE_ENGINE_PATH, "--stdio"], {
      env: { ...process.env, FAKE_ENGINE_DESKTOP: "1" },
      stdio: "pipe",
    })
    children.push(child)
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as { method?: string; params?: { message?: unknown } }
      const text = message.params?.message
      if (message.method !== "engine.log" || typeof text !== "string" || !text.startsWith(RECEIVED)) return
      const method = (JSON.parse(text.slice(RECEIVED.length)) as { method: string }).method
      methods.push(method)
      const count = methods.filter((seen) => seen === method).length
      for (const waiter of waiters) if (waiter.method === method && waiter.n === count) waiter.resolve()
    })
    return child
  }
  return {
    factory,
    methods,
    nth: (method, n) =>
      new Promise((resolve, reject) => {
        if (methods.filter((seen) => seen === method).length >= n) return resolve()
        const timer = setTimeout(
          () => reject(new Error(`waited out the test budget for ${method} #${n}`)),
          remainingTestTime(),
        )
        waiters.push({
          method,
          n,
          resolve: () => {
            clearTimeout(timer)
            resolve()
          },
        })
      }),
  }
}

function logger(): ComponentLogger & { readonly warnings: string[] } {
  const warnings: string[] = []
  return { warnings, info() {}, warn: (message) => void warnings.push(message), error() {} }
}

function componentContext(log: ComponentLogger): ComponentContext {
  return { logger: log, config: { getFlag: () => undefined } }
}

function register(options: {
  readonly block?: Record<string, unknown>
  readonly platform?: string
  readonly engineChild?: ChildFactory
  readonly pi?: FakeExtensionAPI
  readonly omoConfig?: Record<string, unknown>
  readonly registrationMode?: "tool" | "eval-binding"
  readonly loadRuntime?: () => Promise<unknown>
  readonly evalAdmission?: ((name: string, input: unknown, scope: unknown) => Promise<unknown>) | null
}) {
  const pi = options.pi ?? new HostApi()
  const log = logger()
  const engine = fakeEngine()
  const defaultAdmission =
    pi instanceof EvalBindingHost
      ? async (name: string, input: unknown, scope: unknown) => {
          pi.admission.calls.push({ name, input, scope })
          if (pi.admission.error !== undefined) throw new Error(pi.admission.error)
          return {
            release: () => {
              pi.admission.releases += 1
            },
          }
        }
      : undefined
  const evalAdmission = Object.hasOwn(options, "evalAdmission")
    ? (options.evalAdmission ?? undefined)
    : defaultAdmission
  const component = createComputerUseComponent({
    platform: options.platform ?? "linux",
    env: { HOME: homeWith(options.omoConfig) },
    engineChild: () => options.engineChild ?? engine.factory,
    loadSettings: (_cwd: string, platform: string) => resolveComputerSettings(options.block, platform),
    ...(options.loadRuntime === undefined ? {} : { loadRuntime: options.loadRuntime }),
    ...(evalAdmission === undefined ? {} : { evalAdmission }),
    registrationMode: options.registrationMode,
  } as never)
  component.register(pi, componentContext(log))
  return { pi, log, engine }
}

function hostContext(sessionId = "session-1") {
  return {
    cwd: "/work",
    model: undefined,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => "/tmp/omo-computer-use-test" + (sessionId === "session-1" ? "" : "-" + sessionId),
    },
  }
}

function evalScope(overrides: Record<string, unknown> = {}) {
  const signal = new AbortController().signal
  const lifecycle = {
    cell: new AbortController().signal,
    turn: new AbortController().signal,
    kernel: new AbortController().signal,
    context: new AbortController().signal,
    session: new AbortController().signal,
  }
  return {
    sessionId: "session-1",
    generation: 1,
    cellId: "cell-1",
    turnIndex: 0,
    scopeId: "scope-1",
    signal,
    lifecycle,
    ...overrides,
  }
}

function commandContext(sessionId = "session-1") {
  const notices: string[] = []
  return {
    notices,
    ctx: { ...hostContext(sessionId), ui: { notify: (message: string) => void notices.push(message) } },
  }
}

async function runCommand(pi: FakeExtensionAPI, args: string, sessionId = "session-1"): Promise<string[]> {
  const command = pi.commands.find((registration) => registration.name === "computer")
  if (command === undefined) throw new Error("/computer is not registered")
  const { notices, ctx } = commandContext(sessionId)
  await (command.options.handler as (args: string, ctx: unknown) => Promise<void>)(args, ctx)
  return notices
}

function tool(pi: FakeExtensionAPI, name: string): Record<string, unknown> | undefined {
  return pi.tools.find((registered) => registered.name === name)
}

type Parser = (input: Record<string, unknown>, cwd: string) => Array<{ patterns: readonly string[] }>

describe("computer-use component", () => {
  test("consent-gated eval binding is standalone, lazy, and dispatches without tools", async () => {
    const pi = new EvalBindingHost()
    const { engine } = register({
      pi,
      registrationMode: "eval-binding",
      evalAdmission: async (name, input, scope) => {
        pi.admission.calls.push({ name, input, scope })
        return {
          release: () => {
            pi.admission.releases += 1
          },
        }
      },
    })
    expect(pi.tools).toEqual([])
    expect(pi.getEvalBindings()).toEqual([{ name: "computer" }])
    expect(pi.bindings[0].javascript).not.toContain("tool.computer")
    expect(pi.bindings[0].python).not.toContain("computer_actions")
    expect(engine.methods).toEqual([])
  })

  test("consent-gated eval binding fails closed without required host capabilities", () => {
    const pi = new HostApi()
    const { log } = register({ pi, registrationMode: "eval-binding" })
    expect(pi.tools).toEqual([])
    expect(log.warnings.some((message) => message.includes("computer-use skipped"))).toBe(true)
  })

  test("consent-gated eval binding is absent on unsupported hosts", () => {
    const pi = new EvalBindingHost()
    register({ pi, platform: "freebsd", registrationMode: "eval-binding" })
    expect(pi.getEvalBindings()).toEqual([])
    expect(pi.tools).toEqual([])
  })

  test("consent-gated eval binding honors off and revoked cell signals before dispatch", async () => {
    const pi = new EvalBindingHost()
    register({ pi, registrationMode: "eval-binding" })
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
    const binding = pi.bindings[0]
    const controller = new AbortController()
    controller.abort(new Error("cell revoked"))
    await expect(
      binding.dispatch({ action: "capabilities" }, evalScope({ signal: controller.signal })),
    ).rejects.toThrow("cell revoked")
    await runCommand(pi, "off")
    await expect(binding.dispatch({ action: "capabilities" }, evalScope())).rejects.toThrow("Computer use is off")
  })

  test("consent-gated eval binding rejects missing host context, wrong session, and missing lifecycle before loading", async () => {
    const pi = new EvalBindingHost()
    let loads = 0
    register({
      pi,
      registrationMode: "eval-binding",
      loadRuntime: async () => {
        loads += 1
        return import("#omo-computer-use-runtime")
      },
    })
    const binding = pi.bindings[0]
    await expect(binding.dispatch({ action: "capabilities" }, evalScope())).rejects.toThrow(
      "host context is unavailable",
    )
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
    await expect(
      binding.dispatch({ action: "capabilities" }, evalScope({ sessionId: "other-session" })),
    ).rejects.toThrow("host context is unavailable")
    await expect(
      binding.dispatch({ action: "capabilities" }, { ...evalScope(), lifecycle: undefined }),
    ).rejects.toThrow("scope is stale")
    await expect(binding.dispatch({ action: "capabilities" }, { ...evalScope(), signal: undefined })).rejects.toThrow(
      "scope is stale",
    )
    await expect(
      binding.dispatch(
        { action: "capabilities" },
        {
          ...evalScope(),
          lifecycle: { ...evalScope().lifecycle, kernel: undefined },
        },
      ),
    ).rejects.toThrow("scope is stale")
    expect(loads).toBe(0)
  })

  test("consent-gated eval binding rechecks revocation after runtime load", async () => {
    const pi = new EvalBindingHost()
    let resolveLoad!: (module: unknown) => void
    let loadStarted!: () => void
    const started = new Promise<void>((resolve) => {
      loadStarted = resolve
    })
    const loadRuntime = () =>
      new Promise<unknown>((resolve) => {
        loadStarted()
        resolveLoad = resolve
      })
    register({ pi, registrationMode: "eval-binding", loadRuntime })
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
    const binding = pi.bindings[0]
    const controller = new AbortController()
    const dispatch = binding.dispatch({ action: "capabilities" }, evalScope({ signal: controller.signal }))
    await started
    controller.abort(new Error("revoked while loading"))
    resolveLoad({
      createComputerUseRuntime: () => ({
        computerTool: { execute: async () => ({ details: { value: "unexpected" } }) },
        computerActionsTool: { execute: async () => ({ details: { value: "unexpected" } }) },
        handle: { onActivationChange() {} },
      }),
    })
    await expect(dispatch).rejects.toThrow("revoked while loading")
  })

  test("consent-gated eval binding fails closed for every lifecycle signal during load", async () => {
    for (const resource of ["cell", "turn", "kernel", "context", "session"] as const) {
      const pi = new EvalBindingHost()
      let resolveLoad!: (module: unknown) => void
      let loadStarted!: () => void
      const started = new Promise<void>((resolve) => {
        loadStarted = resolve
      })
      const loadRuntime = () =>
        new Promise<unknown>((resolve) => {
          loadStarted()
          resolveLoad = resolve
        })
      register({ pi, registrationMode: "eval-binding", loadRuntime })
      await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
      const binding = pi.bindings[0]
      const controller = new AbortController()
      const pending = binding.dispatch(
        { action: "capabilities" },
        evalScope({
          lifecycle: { ...evalScope().lifecycle, [resource]: controller.signal },
        }),
      )
      await started
      controller.abort(new Error(`${resource} revoked while loading`))
      resolveLoad({
        createComputerUseRuntime: () => ({
          computerTool: { execute: async () => ({ details: { value: "unexpected" } }) },
          computerActionsTool: { execute: async () => ({ details: { value: "unexpected" } }) },
          handle: { onActivationChange() {} },
        }),
      })
      await expect(pending).rejects.toThrow(`${resource} revoked while loading`)
    }
  })

  test("consent-gated eval binding rejects a host context handoff during lazy load", async () => {
    const pi = new EvalBindingHost()
    let resolveLoad!: (module: unknown) => void
    let loadStarted!: () => void
    const started = new Promise<void>((resolve) => {
      loadStarted = resolve
    })
    const loadRuntime = () =>
      new Promise<unknown>((resolve) => {
        loadStarted()
        resolveLoad = resolve
      })
    register({ pi, registrationMode: "eval-binding", loadRuntime })
    const first = hostContext()
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, first)
    const binding = pi.bindings[0]
    const pending = binding.dispatch({ action: "capabilities" }, evalScope())
    await started
    await pi.dispatch("session_start", { type: "session_start", reason: "handoff" }, hostContext())
    resolveLoad({
      createComputerUseRuntime: () => ({
        computerTool: { execute: async () => ({ details: { value: "unexpected" } }) },
        computerActionsTool: { execute: async () => ({ details: { value: "unexpected" } }) },
        handle: { onActivationChange() {} },
      }),
    })
    await expect(pending).rejects.toThrow("host context changed")
  })

  test("consent-gated eval binding rejects lifecycle revocation after execute returns", async () => {
    const pi = new EvalBindingHost()
    let release!: (value: unknown) => void
    const action = new Promise<unknown>((resolve) => {
      release = resolve
    })
    register({
      pi,
      registrationMode: "eval-binding",
      loadRuntime: async () => ({
        createComputerUseRuntime: () => ({
          computerTool: {
            execute: async () => action,
          },
          computerActionsTool: { execute: async () => ({ details: { value: "unexpected" } }) },
          handle: { onActivationChange() {} },
        }),
      }),
    })
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
    const binding = pi.bindings[0]
    const controller = new AbortController()
    const scope = evalScope({ lifecycle: { ...evalScope().lifecycle, kernel: controller.signal } })
    const pending = binding.dispatch({ action: "capabilities" }, scope)
    controller.abort(new Error("kernel revoked during execution"))
    release({ details: { value: "stale" } })
    await expect(pending).rejects.toThrow("kernel revoked during execution")
  })

  test("consent-gated eval binding fails closed when host admission is unavailable", async () => {
    const pi = new EvalBindingHost()
    register({ pi, registrationMode: "eval-binding", evalAdmission: null })
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
    await expect(pi.bindings[0].dispatch({ action: "mutate" }, evalScope())).rejects.toThrow(
      "Computer binding host admission is unavailable",
    )
    expect(pi.admission.calls).toHaveLength(0)
  })

  test("consent-gated eval binding keeps the sink untouched for denied, stale, read-only, replacement, and stop races", async () => {
    for (const error of [
      "consent_required",
      "consent_expired",
      "session_stale",
      "read_only_mutation",
      "window_changed",
      "stop_active",
      "lease_held",
    ]) {
      const pi = new EvalBindingHost()
      pi.admission.error = error
      let executions = 0
      register({
        pi,
        registrationMode: "eval-binding",
        evalAdmission: async (name, input, scope) => {
          pi.admission.calls.push({ name, input, scope })
          if (pi.admission.error !== undefined) throw new Error(pi.admission.error)
          return {
            release: () => {
              pi.admission.releases += 1
            },
          }
        },
        loadRuntime: async () => ({
          createComputerUseRuntime: () => ({
            computerTool: {
              execute: async () => {
                executions += 1
                return { details: { value: "sent" } }
              },
            },
            computerActionsTool: { execute: async () => ({ details: { value: "unused" } }) },
            handle: { onActivationChange() {} },
          }),
        }),
      })
      await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
      await expect(pi.bindings[0].dispatch({ action: "mutate" }, evalScope())).rejects.toThrow(error)
      expect(executions).toBe(0)
      expect(pi.admission.releases).toBe(0)
    }
  })

  test("consent-gated eval binding relinquishes exactly once after execution and on execution failure", async () => {
    for (const outcome of ["ok", "fail"] as const) {
      const pi = new EvalBindingHost()
      register({
        pi,
        registrationMode: "eval-binding",
        evalAdmission: async (name, input, scope) => {
          pi.admission.calls.push({ name, input, scope })
          return {
            release: () => {
              pi.admission.releases += 1
            },
          }
        },
        loadRuntime: async () => ({
          createComputerUseRuntime: () => ({
            computerTool: {
              execute: async () =>
                outcome === "ok" ? { details: { value: "sent" } } : Promise.reject(new Error("sink failed")),
            },
            computerActionsTool: { execute: async () => ({ details: { value: "unused" } }) },
            handle: { onActivationChange() {} },
          }),
        }),
      })
      await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
      const pending = pi.bindings[0].dispatch({ action: "mutate" }, evalScope())
      if (outcome === "ok") await expect(pending).resolves.toBe("sent")
      else await expect(pending).rejects.toThrow("sink failed")
      expect(pi.admission.calls).toHaveLength(1)
      expect(pi.admission.releases).toBe(1)
    }
  })

  test("consent-gated eval binding keeps a live session's context when another session starts and shuts down", async () => {
    const pi = new EvalBindingHost()
    register({
      pi,
      registrationMode: "eval-binding",
      loadRuntime: async () => ({
        createComputerUseRuntime: () => ({
          computerTool: { execute: async () => ({ details: { value: "sent" } }) },
          computerActionsTool: { execute: async () => ({ details: { value: "unused" } }) },
          handle: { onActivationChange() {} },
        }),
      }),
    })
    const first = hostContext()
    const second = hostContext("session-2")
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, first)
    await pi.dispatch("session_start", { type: "session_start", reason: "new" }, second)

    // when: the second session shuts down while the first is still live
    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "new" }, second)

    // then: the first session's dispatch still has its host context
    await expect(pi.bindings[0].dispatch({ action: "mutate" }, evalScope())).resolves.toBe("sent")
  })

  test("consent-gated eval binding toggles each session separately and ignores a session with no host context", async () => {
    const pi = new EvalBindingHost()
    register({
      pi,
      registrationMode: "eval-binding",
      loadRuntime: async () => ({
        createComputerUseRuntime: () => ({
          computerTool: { execute: async () => ({ details: { value: "sent" } }) },
          computerActionsTool: { execute: async () => ({ details: { value: "unused" } }) },
          handle: { onActivationChange() {} },
        }),
      }),
    })
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext("session-2"))

    // when: session-2 turns computer use off, and so does a session that never started
    await runCommand(pi, "off", "session-2")
    await runCommand(pi, "off", "session-3")

    // then: only session-2 is off; session-1 is still on and session-3 still has no host context
    await expect(pi.bindings[0].dispatch({}, evalScope({ sessionId: "session-2" }))).rejects.toThrow(
      "Computer use is off",
    )
    await expect(pi.bindings[0].dispatch({}, evalScope())).resolves.toBe("sent")
    await expect(pi.bindings[0].dispatch({}, evalScope({ sessionId: "session-3" }))).rejects.toThrow(
      "host context is unavailable",
    )

    // and: starting session-2 again resets its toggle to on
    await pi.dispatch("session_start", { type: "session_start", reason: "next" }, hostContext("session-2"))
    await expect(pi.bindings[0].dispatch({}, evalScope({ sessionId: "session-2" }))).resolves.toBe("sent")
  })

  test("session_start resets eval binding off state for the next host session", async () => {
    const pi = new EvalBindingHost()
    register({
      pi,
      registrationMode: "eval-binding",
      loadRuntime: async () => ({
        createComputerUseRuntime: () => ({
          computerTool: { execute: async () => ({ details: { value: { ok: true } } }) },
          computerActionsTool: { execute: async () => ({ details: { value: {} } }) },
          handle: { onActivationChange() {} },
        }),
      }),
    })
    const first = hostContext()
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, first)
    await runCommand(pi, "off")
    await expect(pi.bindings[0].dispatch({}, evalScope())).rejects.toThrow("Computer use is off")
    await pi.dispatch("session_start", { type: "session_start", reason: "next" }, hostContext())
    await expect(pi.bindings[0].dispatch({}, evalScope())).resolves.toBeDefined()
  })

  test("#given a supported host #when registered #then a search-exposed computer tool with its prelude and tiers exists and no engine starts", async () => {
    // given / when
    const { pi, engine } = register({})
    const computer = tool(pi, "computer")

    // then
    expect(computer?.exposure).toBe("search")
    expect(computer?.kernelPrelude).toBeDefined()
    const parse = computer?.permissionParser as Parser
    expect(parse({ action: "call", chain: [{ method: "click", args: [1, 2] }] }, "/work")[0]?.patterns).toEqual([
      "exec",
    ])
    expect(parse({ action: "call", chain: [{ method: "screenshot" }] }, "/work")[0]?.patterns).toEqual(["read"])
    expect(engine.methods).toEqual([])
  })

  test("#given an unsupported host #when registered #then no tool exists and /computer names the unsupported system", async () => {
    // given / when
    const { pi } = register({ platform: "freebsd" })

    // then
    expect(pi.tools).toEqual([])
    expect(await runCommand(pi, "on")).toEqual([COMPUTER_UNAVAILABLE_MESSAGE.unsupported_host])
  })

  test("#given computer.enabled false #when registered #then no tool, no skill, and /computer names the off switch", async () => {
    // given / when
    const { pi } = register({ block: { enabled: false } })

    // then
    expect(pi.tools).toEqual([])
    expect(await pi.dispatch("resources_discover", {})).toEqual([])
    expect(await runCommand(pi, "status")).toEqual([COMPUTER_UNAVAILABLE_MESSAGE.disabled])
  })

  test("#given cua_adapter #when registered #then computer_actions exists with its own tiers, and not otherwise", async () => {
    // given / when
    const withAdapter = register({ block: { cuaAdapter: true } }).pi
    const without = register({}).pi

    // then
    const parse = tool(withAdapter, "computer_actions")?.permissionParser as Parser | undefined
    expect(parse?.({ action: "screenshot" }, "/work")[0]?.patterns).toEqual(["read"])
    expect(
      parse?.({ action: "batch", actions: [{ action: "screenshot" }, { action: "click", x: 1, y: 2 }] }, "/work")[0]
        ?.patterns,
    ).toEqual(["exec"])
    expect(tool(without, "computer_actions")).toBeUndefined()
  })

  test("#given a host without getActiveTools/setActiveTools/executeTool #when registered #then it warns and registers nothing", async () => {
    // given / when
    const { pi, log } = register({ pi: new FakeExtensionAPI() })

    // then
    expect(pi.tools).toEqual([])
    expect(log.warnings.some((message) => message.includes("computer-use skipped"))).toBe(true)
    const notices = await runCommand(pi, "on")
    expect(notices).toEqual([COMPUTER_UNAVAILABLE_MESSAGE.host_api_missing])
    expect(notices[0]?.match(/`([^`]+)`/)?.[1]).toBe("omo update")
  })

  test("#given an invalid computer block #when registered #then it warns and registers nothing", async () => {
    // given / when
    const { pi, log } = register({ block: { maxWidth: -1 } })

    // then
    expect(pi.tools).toEqual([])
    expect(log.warnings.some((message) => message.includes("invalid computer settings"))).toBe(true)
    expect(await runCommand(pi, "on")).toEqual([COMPUTER_UNAVAILABLE_MESSAGE.invalid_settings])
  })

  test("#given the tool is activated #when tool_activated fires #then the engine session opens, the stop chord arms, and the tool stays active", async () => {
    // given
    const { pi, engine } = register({})
    const host = pi as HostApi

    // when
    await pi.dispatch("tool_activated", { type: "tool_activated", toolNames: ["computer"] }, hostContext())
    await engine.nth("stopPath.start", 1)

    // then
    expect(engine.methods.filter((method) => method === "session.open")).toHaveLength(1)
    expect(host.active).toContain("computer")
    expect(await runCommand(pi, "status")).toEqual([expect.stringContaining("engine: ready\nprelude: active")])
  })

  test("#given another tool activates #when tool_activated fires #then no engine starts", async () => {
    // given
    const { pi, engine } = register({})

    // when
    await pi.dispatch("tool_activated", { type: "tool_activated", toolNames: ["x_search"] }, hostContext())

    // then
    expect(engine.methods).toEqual([])
    expect(await runCommand(pi, "status")).toEqual([
      expect.stringMatching(/engine: not started \([^\n]+\)\nprelude: inactive/),
    ])
  })

  test("#given an active session #when /computer off runs #then the engine session closes and the tool leaves the active set", async () => {
    // given
    const { pi, engine } = register({})
    const host = pi as HostApi
    await pi.dispatch("tool_activated", { type: "tool_activated", toolNames: ["computer"] }, hostContext())
    await engine.nth("stopPath.start", 1)

    // when
    await runCommand(pi, "off")
    await engine.nth("session.close", 1)

    // then
    expect(host.active).not.toContain("computer")
  })

  test("#given cua_adapter #when /computer on then off runs #then computer_actions joins and leaves the active set with computer", async () => {
    // given
    const { pi, engine } = register({ block: { cuaAdapter: true } })
    const host = pi as HostApi

    // when
    await runCommand(pi, "on")
    await engine.nth("stopPath.start", 1)
    const whileOn = host.getActiveTools()
    await runCommand(pi, "off")
    await engine.nth("session.close", 1)

    // then
    expect(whileOn).toEqual(expect.arrayContaining(["read", "bash", "computer", "computer_actions"]))
    expect(host.getActiveTools()).toEqual(["read", "bash"])
  })

  test("#given no cua_adapter #when /computer on runs #then only computer is activated", async () => {
    // given
    const { pi, engine } = register({})
    const host = pi as HostApi

    // when
    await runCommand(pi, "on")
    await engine.nth("stopPath.start", 1)

    // then
    expect(host.getActiveTools()).toEqual(["read", "bash", "computer"])
  })

  test("#given cua_adapter #when registered #then both tools publish dev's root-object parameter schemas byte for byte", () => {
    // given: the #9049 root-object schemas as dev published them; Anthropic tool search rejects a root union
    const published = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "published-parameters.fixture.json"), "utf8"),
    ) as Record<string, unknown>

    // when
    const { pi } = register({ block: { cuaAdapter: true } })

    // then
    for (const name of ["computer", "computer_actions"]) {
      const parameters = tool(pi, name)?.parameters as { type?: unknown } | undefined
      expect(parameters?.type).toBe("object")
      expect(JSON.stringify(parameters)).toBe(JSON.stringify(published[name]))
    }
  })

  test("#given a registered component #when only startup events fire #then the runtime loads on first use and once", async () => {
    // given
    let loads = 0
    const pi = new HostApi()
    const engine = fakeEngine()
    createComputerUseComponent({
      platform: "linux",
      engineChild: () => engine.factory,
      loadSettings: (_cwd, platform) => resolveComputerSettings({ cuaAdapter: true }, platform),
      loadRuntime: () => {
        loads += 1
        return import("#omo-computer-use-runtime")
      },
    }).register(pi, componentContext(logger()))

    // when: everything a session that never uses the desktop dispatches
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, hostContext())
    await pi.dispatch("resources_discover", {})
    await pi.dispatch("tool_activated", { type: "tool_activated", toolNames: ["x_search"] }, hostContext())
    await pi.dispatch("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "read",
      args: {},
    })
    await pi.dispatch("tool_execution_end", {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "read",
      isError: false,
      result: {},
    })
    const beforeUse = loads
    const status = await runCommand(pi, "status")
    const execute = tool(pi, "computer")?.execute as (
      ...args: unknown[]
    ) => Promise<{ content: Array<{ text?: string }> }>
    const closed = await execute("call-1", { action: "close" }, undefined, undefined, hostContext())

    // then
    expect(beforeUse).toBe(0)
    expect(loads).toBe(1)
    expect(status).toEqual([expect.stringContaining("Computer use: enabled=true active=false engine=not started")])
    expect(closed.content[0]?.text).toBe("Closed the desktop session.")
    expect(engine.methods).toEqual([])
  })

  test("#given the runtime never loaded #when the session shuts down #then it stays unloaded", async () => {
    // given
    let loads = 0
    const pi = new HostApi()
    createComputerUseComponent({
      platform: "linux",
      engineChild: () => fakeEngine().factory,
      loadSettings: (_cwd, platform) => resolveComputerSettings(undefined, platform),
      loadRuntime: () => {
        loads += 1
        return import("#omo-computer-use-runtime")
      },
    }).register(pi, componentContext(logger()))

    // when
    await pi.dispatch("session_shutdown", {})

    // then
    expect(loads).toBe(0)
  })

  test("#given an enabled host #when resources_discover fires #then the computer skill path is contributed", async () => {
    // given
    const { pi } = register({})

    // when
    const [contribution] = (await pi.dispatch("resources_discover", {})) as Array<{ skillPaths: string[] }>

    // then
    expect(contribution?.skillPaths).toHaveLength(1)
    expect(existsSync(contribution?.skillPaths[0] ?? "")).toBe(true)
  })

  test("#given the host already loaded a user skill named computer-use #when resources_discover fires #then the built-in skill yields and is not contributed", async () => {
    // given
    const { pi } = register({ pi: new UserSkillHost("/home/me/.omo/agent/skills/computer-use/SKILL.md") })

    // when
    const results = await pi.dispatch("resources_discover", {
      type: "resources_discover",
      cwd: "/work",
      reason: "startup",
    })

    // then
    expect(contributedSkillPaths(results)).toEqual([])
    expect(tool(pi, "computer")).toBeDefined()
  })

  test("#given the only loaded computer-use skill is the built-in copy #when resources_discover fires again #then it is still contributed", async () => {
    // given: a runtime that kept the previous pass's skill set
    const first = register({})
    const [builtIn] = contributedSkillPaths(await first.pi.dispatch("resources_discover", {}))
    const { pi } = register({ pi: new UserSkillHost(builtIn ?? "") })

    // when
    const results = await pi.dispatch("resources_discover", {})

    // then
    expect(contributedSkillPaths(results)).toEqual([builtIn ?? ""])
  })

  test("#given disabled_skills names computer-use #when resources_discover fires #then no skill is contributed and the tool stays", async () => {
    // given
    const { pi } = register({ omoConfig: { disabled_skills: ["computer-use"] } })

    // when
    const results = await pi.dispatch("resources_discover", {
      type: "resources_discover",
      cwd: "/work",
      reason: "startup",
    })

    // then
    expect(contributedSkillPaths(results)).toEqual([])
    expect(tool(pi, "computer")).toBeDefined()
  })

  test("#given the built-in skill yielded to a user skill #when /computer status runs #then one line names the user's skill in its place", async () => {
    // given
    const userSkill = "/home/me/.omo/agent/skills/computer-use/SKILL.md"
    const { pi } = register({ pi: new UserSkillHost(userSkill) })
    await pi.dispatch("resources_discover", {})

    // when
    const [status] = await runCommand(pi, "status")

    // then
    const skillLines = (status ?? "").split("\n").filter((line) => line.startsWith("skill:"))
    expect(skillLines).toEqual([
      `skill: your own computer-use skill is active in place of the built-in guide (${userSkill})`,
    ])
  })

  test("#given the built-in skill was contributed #when /computer status runs #then no skill line is added", async () => {
    // given
    const { pi } = register({})
    await pi.dispatch("resources_discover", {})

    // when
    const [status] = await runCommand(pi, "status")

    // then
    expect((status ?? "").split("\n").filter((line) => line.startsWith("skill:"))).toEqual([])
  })
})

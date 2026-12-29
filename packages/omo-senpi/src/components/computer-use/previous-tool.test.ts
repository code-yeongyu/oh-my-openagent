import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { loadSenpiOmoConfig } from "../config-resolution"
import type { ComputerEvalBindingHost } from "./eval-binding"
import { bindingOf, HOST_CONTEXT, host, scope } from "./eval-binding.test-support"
import { registerComputerEval } from "./eval-registration"
import { createComputerUseComponent } from "./index"
import type { ComputerUseRuntimeModule } from "./runtime-loader"
import { resolveOmoComputerSettings } from "./settings"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** What answers a call: the binding's runtime, or the one behind the computer tool. */
const answers = {
  createComputerEvalRuntime: () => ({ dispatch: async () => "binding", close: async () => {} }),
  createComputerUseRuntime: () => ({
    computerTool: { execute: async () => "tool" },
    handle: { onActivationChange: () => {} },
  }),
} as unknown as ComputerUseRuntimeModule

/** A user's home whose session has used computer use, and the build that has the eval binding on. */
function user() {
  const home = mkdtempSync(join(tmpdir(), "omo-computer-previous-tool-"))
  roots.push(home)
  const config = join(home, ".omo", "omo.json")
  const files = {
    [config]: JSON.stringify({ computer: { display: "all" } }),
    [join(home, ".omo", "agent", "settings.json")]: JSON.stringify({ permission: { computer: "allow" } }),
    [join(home, ".omo", "agent", "sessions", "one.jsonl")]: '{"toolName":"computer"}\n',
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, text)
  }

  /** One session of that build. A resumed one comes back with the tools it had active. */
  async function session(reason: "new" | "resume", hasBindings = true) {
    const active = reason === "resume" ? ["read", "eval", "computer"] : ["read", "eval"]
    const bindings: ReturnType<typeof host> = host()
    const pi = Object.assign(new FakeExtensionAPI(), {
      cwd: home,
      getActiveTools: () => active,
      setActiveTools: () => {},
      executeTool: async () => undefined,
      ...((hasBindings ? bindings : {}) as Partial<ComputerEvalBindingHost>),
    })
    const env = { HOME: home, USERPROFILE: home }
    createComputerUseComponent({
      platform: "darwin",
      env,
      registerEval: registerComputerEval,
      evalAdmission: async () => ({ release() {} }),
      loadRuntime: async () => answers,
      loadSettings: (cwd, platform) =>
        resolveOmoComputerSettings(loadSenpiOmoConfig({ cwd, env }).config.computer, platform),
    }).register(pi, {
      logger: { info() {}, warn() {}, error() {} },
      config: { getFlag: () => undefined },
    })
    await pi.dispatch("session_start", { type: "session_start", reason }, HOST_CONTEXT)
    const skills = (await pi.dispatch("resources_discover", {})) as ({ skillPaths: string[] } | undefined)[]
    const [skill] = skills.flatMap((found) => found?.skillPaths ?? [])
    const [tool] = pi.tools as { name: string; execute(): Promise<unknown> }[]
    const names = bindings.getEvalBindings().map(({ name }) => name)
    return {
      tools: pi.tools.map(({ name }) => name),
      bindings: names,
      isBindingSkill: readFileSync(skill ?? "", "utf8").includes("computer.diagnose()"),
      answer:
        names.length > 0
          ? await bindingOf(bindings).dispatch({ action: "capabilities" }, scope().scope)
          : await tool?.execute(),
    }
  }

  /** Every file of the user but the one they edit, with its time. */
  const data = () =>
    (readdirSync(home, { recursive: true }) as string[])
      .map((name) => join(home, name))
      .filter((path) => path !== config && statSync(path).isFile())
      .sort()
      .map((path) => [path, statSync(path).mtimeMs, readFileSync(path, "utf8")])

  const set = (computer: object) => writeFileSync(config, JSON.stringify({ computer }))
  return { session, data, set, config: () => readFileSync(config, "utf8") }
}

const BINDING = { tools: [], bindings: ["computer"], isBindingSkill: true, answer: "binding" }
const TOOL = { tools: ["computer"], bindings: [], isBindingSkill: false, answer: "tool" }

test.each(["new", "resume"] as const)(
  "one setting brings the previous tool back and takes it away again, in a session that is %s",
  async (reason) => {
    const { session, data, set, config } = user()
    const before = data()
    expect(await session(reason)).toEqual(BINDING)
    set({ display: "all", previous_tool: true })
    const written = config()
    expect(await session(reason)).toEqual(TOOL)
    expect(config()).toBe(written)
    set({ display: "all", previous_tool: false })
    expect(await session(reason)).toEqual(BINDING)
    set({ display: "all" })
    expect(await session(reason)).toEqual(BINDING)
    expect(data()).toEqual(before)
  },
)

test("the previous tool needs no eval bindings of the host, and the other settings still count", async () => {
  const { session, set } = user()
  set({ previous_tool: true, cua_adapter: true })
  expect(await session("new", false)).toEqual({ ...TOOL, tools: ["computer", "computer_actions"] })
})

import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { type ChildEngine, launchEngine, type LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { bindingOf, HOST_CONTEXT, host, noConsentFile, scope } from "./eval-binding.test-support"
import type { EvalHost } from "./eval-engine"
import { registerComputerEval } from "./eval-registration"
import { hostLifecycleSource } from "./registration-support"

const rogue = join(import.meta.dir, "../../../../omo-computer-sdk/test/fixtures/rogue-engine.mjs")
const ends: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end()
})

/** The registered binding over a real child process that misbehaves as `mode` and the typed text say. */
async function session(mode = "", cancelGraceMs?: number) {
  const pi = new FakeExtensionAPI()
  pi.setFlag("permission", "computer=allow")
  const binding = host()
  const screen: string[] = []
  let onSent = () => {}
  async function launch(options: LaunchOptions): Promise<ChildEngine> {
    const engine = await launchEngine({ ...options, command: process.execPath, args: [rogue, mode], cancelGraceMs })
    return {
      ...engine,
      request(step, signal) {
        const reply = engine.request(step, signal)
        onSent()
        return reply
      },
    }
  }
  registerComputerEval({
    env: {},
    pi,
    host: binding,
    settings: resolveComputerSettings({ enginePath: "/engine" }),
    admission: async () => ({ release() {} }),
    lifecycle: hostLifecycleSource(pi),
    log: { warn: () => {} },
    async loadRuntime() {
      const actual = await import("./runtime")
      return {
        ...actual,
        createComputerEvalRuntime: (options: ComputerSettings, session: EvalHost) =>
          actual.createComputerEvalRuntime(options, session, launch, noConsentFile),
      }
    },
  })
  const context = {
    ...HOST_CONTEXT,
    ui: { notify: (message: string, level: string) => void screen.push(`${level}: ${message}`) },
  }
  await pi.dispatch("session_start", { type: "session_start" }, context)
  const end = (event: string) => pi.dispatch(event, { type: event }, context)
  ends.push(() => end("session_shutdown"))
  /** Each call comes from a kernel of its own. */
  const type = (text: string) =>
    bindingOf(binding).dispatch({ action: "call", chain: [{ method: "type", args: ["1", text] }] }, scope().scope)
  const sent = () => new Promise<void>((resolve) => (onSent = resolve))
  return { screen, end, type, sent }
}

describe("the word to the user", () => {
  test.each([
    ["a desktop that did not come back, then the release", "", "not-back"],
    ["a key that stays down, then the release that fails for it", "holds-key", "key-down"],
    ["an engine that crashed", "", "exit"],
    ["a release that fails", "loses-desktop", "ok"],
    ["a release that is never answered", "keeps-desktop", "ok", 1],
  ])("%s: once on the screen", async (_name, mode, text, cancelGraceMs?: number) => {
    const { screen, end, type } = await session(mode, cancelGraceMs)
    await type(text)
    await end("agent_end")
    await end("session_shutdown")
    expect(screen).toEqual([expect.stringMatching(/^warning: Computer use /)])
  })

  test("nothing when the desktop came back", async () => {
    const { screen, end, type } = await session()
    await type("ok")
    await end("agent_end")
    await end("session_shutdown")
    expect(screen).toEqual([])
  })
})

test("the end of the run waits for a call of another kernel no longer than its cancel and the release may take", async () => {
  const { screen, end, type, sent } = await session("", 1)
  await type("ok")
  const isSent = sent()
  // Nothing of its own ends this call, and the engine never answers it.
  const running = type("hang")
  await isSent
  await end("agent_end")
  expect(await running).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
  expect(screen).toHaveLength(1)
})

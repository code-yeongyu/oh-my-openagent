import { spawn } from "node:child_process"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { beforeAll, expect, test } from "vitest"

import { createComputerPrelude } from "../../omo-computer-prelude/src/index.ts"
import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

type Tools = ReturnType<typeof createComputerTools>

/** The error fields a kernel bridge hands to the model's code. */
function fields(error: unknown) {
  const { code, reason, step, report, observation, reports, auditIds } = Object(error)
  return { code, reason, step, report, observation, reports, auditIds }
}

async function inJavaScript(tools: Tools) {
  const window = createComputerPrelude({
    computer: (data) => tools.computer("js", data),
    computer_actions: (data) => tools.computer_actions("js", data),
  }).window("101")
  const click = { action: "click", x: 10, y: 10 } as const
  const outcome: unknown[] = []
  for (const run of [
    () => window.batch([{ action: "type", text: "one" }, click, { action: "type", text: "three" }, click]),
    () => window.type("three"),
  ]) {
    await run().then(
      () => expect.unreachable("a refused cell returned a value"),
      (error) => outcome.push(fields(error)),
    )
  }
  await window.observe()
  await window.type("four")
  return outcome
}

async function inPython(tools: Tools) {
  const child = spawn("python3", ["-B", join(import.meta.dirname, "fixtures/cell.py")], {
    stdio: ["pipe", "pipe", "inherit"],
  })
  for await (const line of createInterface({ input: child.stdout })) {
    const message = JSON.parse(line)
    if ("outcome" in message) return message.outcome
    const call = message.tool === "computer" ? tools.computer : tools.computer_actions
    const reply = await call("py", message.data).then(
      (value) => ({ value }),
      (error) => ({ error: fields(error) }),
    )
    child.stdin.write(`${JSON.stringify(reply)}\n`)
  }
  throw new Error("The Python cell ended without an outcome")
}

test.each([
  ["JavaScript", inJavaScript],
  ["Python", inPython],
])("a %s cell stops at its second step and stays stopped until it observes", async (_language, run) => {
  const subject = await realEngine(binary)
  try {
    const outcome = await run(createComputerTools(subject.engine))
    const [first] = await subject.audited()
    expect(outcome).toMatchObject([
      {
        code: "InvalidCoordinateFrame",
        reason: "frame_required",
        step: 2,
        reports: [{ auditIds: [first] }],
        observation: { generation: expect.any(Number) },
      },
      { code: "ControlRequired", reason: "needs_observe", step: 1, reports: [] },
    ])
    expect(await subject.delivered()).toEqual(["text one", "text four"])
  } finally {
    await subject.dispose()
  }
})

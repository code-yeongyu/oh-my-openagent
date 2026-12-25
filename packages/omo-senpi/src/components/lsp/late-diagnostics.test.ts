import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PostEditDiagnosticsOutcome } from "@oh-my-opencode/lsp-core/post-edit"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createLspComponent } from "./index"

const CLEAN = "No diagnostics found"
const errorText = (path: string, detail: string) => `LSP errors detected in ${path}, please fix:\n${detail}`

function setup(mode = "rpc") {
  const pi = new FakeExtensionAPI()
  const checks: {
    readonly path: string
    readonly recompute: boolean | undefined
    readonly finish: (outcome: PostEditDiagnosticsOutcome) => void
  }[] = []
  let onCheck: (() => void) | undefined
  createLspComponent({
    postEdit: {
      runDiagnostics: (path, recompute) => {
        const { promise, resolve } = Promise.withResolvers<PostEditDiagnosticsOutcome>()
        checks.push({ path, recompute, finish: resolve })
        onCheck?.()
        return promise
      },
    },
  }).register(pi, {
    logger: { info() {}, warn() {}, error() {} },
    config: { getFlag: (name) => pi.getFlag(name) },
  })
  const controller = new AbortController()
  const notices: string[] = []
  const ui = { notify: (text: string) => notices.push(text) }
  const ctx = { sessionManager: { getSessionId: () => "s1" }, signal: controller.signal, mode, ui }
  return {
    pi,
    notices,
    checks,
    finish: async (index: number, outcome: PostEditDiagnosticsOutcome) => {
      checks[index]?.finish(outcome)
      await new Promise((resolve) => setImmediate(resolve))
    },
    abort: () => controller.abort(),
    checkStarted: (index: number) =>
      new Promise<void>((resolve) => {
        onCheck = () => {
          if (checks.length > index) resolve()
        }
        onCheck()
      }),
    edit: async (...paths: string[]) => {
      const [result] = await pi.dispatch(
        "tool_result",
        {
          type: "tool_result",
          toolCallId: `write-${paths.join()}`,
          toolName: "write",
          input: paths.length === 1 ? { path: paths[0] } : { filePaths: paths },
          content: [{ type: "text", text: "Wrote file successfully." }],
          isError: false,
        },
        ctx,
      )
      return result
    },
    turnEnd: async (kind: "tools" | "answer") => {
      const [result] = await pi.dispatch(
        "turn_end",
        {
          type: "turn_end",
          outcome: "completed",
          entries: [],
          continue: false,
          toolResults: kind === "tools" ? [{ role: "toolResult" }] : [],
        },
        ctx,
      )
      return result
    },
    runStarts: () => pi.dispatch("agent_start", { type: "agent_start" }, ctx),
    runSettles: () => pi.dispatch("agent_settled", { type: "agent_settled" }, ctx),
    nextMessage: () =>
      new Promise<{ message: Record<string, unknown>; options?: Record<string, unknown> }>((resolve) => {
        pi.sendMessage = (message, options) => resolve({ message, options })
      }),
  }
}

const delivered = (text: string, asksForAnswer: boolean) => ({
  entries: [expect.objectContaining({ type: "custom_message", content: text, display: true })],
  continue: asksForAnswer,
})

describe("omo-senpi lsp late post-edit diagnostics", () => {
  const folders: string[] = []
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
  })
  const realFile = () => {
    const folder = mkdtempSync(join(tmpdir(), "late-diagnostics-"))
    folders.push(folder)
    const path = join(folder, "scratch.ts")
    writeFileSync(path, "export {}\n")
    return path
  }

  for (const [answer, outcome] of [
    ["an error", "broken scratch"],
    ["an unavailability note", { kind: "unconfirmed", text: "Not confirmed", totalDiagnostics: 0 }],
    ["no report yet", { kind: "unpublished" }],
  ] as const) {
    it(`#given an edited file whose check gave ${answer} #when a command removes the file #then nothing about it is delivered or asked again`, async () => {
      const t = setup()
      const path = realFile()
      await t.edit(path)
      if (answer === "no report yet") rmSync(path)
      await t.finish(0, outcome)
      rmSync(path, { force: true })

      expect(await t.turnEnd("answer")).toBeUndefined()
      expect(t.checks).toHaveLength(1)
    })
  }

  it("#given a newer check that waits for the older answer #when the file is removed meanwhile #then the newer check does not run", async () => {
    const t = setup()
    const path = realFile()
    await t.edit(path)
    await t.edit(path)
    rmSync(path)
    await t.finish(0, "old error")

    expect(await t.turnEnd("answer")).toBeUndefined()
    expect(t.checks).toHaveLength(1)
  })

  it("#given a check that outlives the edit #when it finds an error #then the edit returns without it and the next turn end delivers it once", async () => {
    const t = setup()

    expect(await t.edit("a.ts")).toBeUndefined()
    expect(await t.turnEnd("tools")).toBeUndefined()
    await t.finish(0, "broken a")

    expect(await t.turnEnd("tools")).toEqual(delivered(errorText("a.ts", "broken a"), false))
    expect(await t.turnEnd("answer")).toBeUndefined()
  })

  it("#given a check that is already done #when the edit returns #then its error stays in the result and is not repeated", async () => {
    const t = setup()
    const edit = t.edit("a.ts")
    await t.checkStarted(0)
    t.checks[0]?.finish("broken a")

    expect(JSON.stringify(await edit)).toContain("broken a")
    expect(await t.turnEnd("answer")).toBeUndefined()
  })

  it("#given a newer edit of the same file #when both checks report an error #then the newer check starts after the older answer and only its error is delivered", async () => {
    const t = setup()
    await t.edit("a.ts")
    await t.edit("a.ts")
    expect(t.checks).toHaveLength(1)
    t.checks[0]?.finish("old error")
    await t.checkStarted(1)
    await t.finish(1, "new error")

    expect(await t.turnEnd("tools")).toEqual(delivered(errorText("a.ts", "new error"), false))
  })

  for (const [recheck, laterEdit, expected] of [
    [CLEAN, CLEAN, undefined],
    ["still broken", CLEAN, delivered(errorText("a.ts", "still broken"), false)],
    [CLEAN, "broken b", delivered(errorText("b.ts", "broken b"), false)],
  ] as const) {
    it(`#given an error found before another file was edited #when the later edit gives "${laterEdit}" and the recheck "${recheck}" #then exactly what still holds is delivered`, async () => {
      const t = setup()
      await t.edit("a.ts")
      t.checks[0]?.finish("broken a")
      await t.edit("b.ts")

      const turnEnd = t.turnEnd("tools")
      await new Promise((resolve) => setImmediate(resolve))
      expect(t.checks).toHaveLength(2)
      t.checks[1]?.finish(laterEdit)
      await t.checkStarted(2)
      expect(t.checks[2]).toMatchObject({ path: "a.ts", recompute: true })
      t.checks[2]?.finish(recheck)

      expect(await turnEnd).toEqual(expected)
    })
  }

  it("#given a run that would end #when a check is still running #then the turn end waits and asks for one more answer", async () => {
    const t = setup()
    await t.edit("a.ts")
    const turnEnd = t.turnEnd("answer")
    t.checks[0]?.finish("broken a")

    expect(await turnEnd).toEqual(delivered(errorText("a.ts", "broken a"), true))
  })

  for (const silence of [{ kind: "unpublished" }, { kind: "freshness_timeout", text: "Timed out" }] as const) {
    it(`#given a server that is still busy #when its first answer is ${silence.kind} #then the file is checked again and only the error is delivered`, async () => {
      const t = setup()
      await t.edit("a.ts")
      t.checks[0]?.finish(silence)
      await t.checkStarted(1)
      t.checks[1]?.finish("broken a")

      expect(await t.turnEnd("answer")).toEqual(delivered(errorText("a.ts", "broken a"), true))
    })
  }

  it("#given a run that would end #when the server stays silent #then the turn end does not wait for the repeats and the session gets the error later", async () => {
    const t = setup()
    await t.edit("a.ts")
    const turnEnd = t.turnEnd("answer")
    t.checks[0]?.finish({ kind: "unpublished" })

    expect(await turnEnd).toBeUndefined()
    const message = t.nextMessage()
    await t.runSettles()
    t.checks[1]?.finish("broken a")
    expect((await message).message["content"]).toBe(errorText("a.ts", "broken a"))
  })

  for (const [mode, notices] of [
    ["tui", [errorText("a.ts", "broken a")]],
    ["rpc", []],
  ] as const) {
    it(`#given a session in ${mode} mode #when a late error is handed over #then ${notices.length} live notice is shown beside the entry`, async () => {
      const t = setup(mode)
      await t.edit("a.ts")
      await t.finish(0, "broken a")

      expect(await t.turnEnd("tools")).toEqual(delivered(errorText("a.ts", "broken a"), false))
      expect(t.notices).toEqual([...notices])
    })
  }

  it("#given one edit of two files #when one has an error and the other's server is silent #then the turn end delivers the error and only the silent file is asked again", async () => {
    const t = setup()
    await t.edit("a.ts", "b.ts")
    const turnEnd = t.turnEnd("answer")
    t.checks[0]?.finish("broken a")
    t.checks[1]?.finish({ kind: "unpublished" })

    expect(await turnEnd).toEqual(delivered(errorText("a.ts", "broken a"), true))
    expect(t.checks.slice(2).map((check) => check.path)).toEqual(["b.ts"])
    await t.finish(2, "broken b")
    expect(await t.turnEnd("tools")).toEqual(delivered(errorText("b.ts", "broken b"), false))
  })

  it("#given a settled session and one edit of two files #when the silent one reports later #then the session still gets its error", async () => {
    const t = setup()
    await t.edit("a.ts", "b.ts")
    const message = t.nextMessage()
    await t.runSettles()
    t.checks[0]?.finish(CLEAN)
    t.checks[1]?.finish({ kind: "unpublished" })
    await t.checkStarted(2)
    t.checks[2]?.finish("broken b")

    expect((await message).message["content"]).toBe(errorText("b.ts", "broken b"))
  })

  it("#given an aborted run #when its check finds an error later #then the session gets it without a new turn", async () => {
    const t = setup()
    await t.edit("a.ts")
    const message = t.nextMessage()
    await t.runSettles()
    t.checks[0]?.finish("broken a")

    expect(await message).toEqual({
      message: expect.objectContaining({ content: errorText("a.ts", "broken a"), display: true }),
      options: { triggerTurn: false },
    })
    expect(await t.turnEnd("answer")).toBeUndefined()
  })

  it("#given a stop while the turn end waits #when the check finds an error #then it is kept for the settled session", async () => {
    const t = setup()
    await t.edit("a.ts")
    const turnEnd = t.turnEnd("answer")
    t.abort()
    t.checks[0]?.finish("broken a")
    expect(await turnEnd).toBeUndefined()

    const message = t.nextMessage()
    await t.runSettles()
    expect((await message).message["content"]).toBe(errorText("a.ts", "broken a"))
  })

  it("#given a turn end that waits for a silent server #when the person stops the run #then the turn end returns before the answer and the settled session still gets it", async () => {
    const t = setup()
    await t.edit("a.ts")
    const turnEnd = t.turnEnd("answer")
    await new Promise((resolve) => setImmediate(resolve))
    t.abort()
    expect(await turnEnd).toBeUndefined()

    const message = t.nextMessage()
    await t.runSettles()
    t.checks[0]?.finish("broken a")
    expect((await message).message["content"]).toBe(errorText("a.ts", "broken a"))
  })

  it("#given one error found and another check awaited #when the person stops the run #then the found error is kept too", async () => {
    const t = setup()
    await t.edit("a.ts")
    await t.edit("b.ts")
    await t.finish(1, "broken b")
    const turnEnd = t.turnEnd("answer")
    await new Promise((resolve) => setImmediate(resolve))
    t.abort()
    t.checks[0]?.finish(CLEAN)
    expect(await turnEnd).toBeUndefined()

    const message = t.nextMessage()
    await t.runSettles()
    expect((await message).message["content"]).toBe(errorText("b.ts", "broken b"))
  })

  it("#given a new run right after an aborted one #when the old check finds an error #then no message enters the running turn and its turn end delivers it", async () => {
    const t = setup()
    await t.edit("a.ts")
    await t.runSettles()
    await t.runStarts()
    await t.finish(0, "broken a")

    expect(t.pi.messages).toEqual([])
    expect(await t.turnEnd("tools")).toEqual(delivered(errorText("a.ts", "broken a"), false))
  })
})

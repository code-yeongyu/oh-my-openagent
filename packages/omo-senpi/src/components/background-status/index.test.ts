/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { BACKGROUND_STATUS_KEY, createBackgroundStatusComponent } from "./index"

function createTestContext(): ComponentContext {
  return {
    logger: { info() {}, warn() {}, error() {} },
    config: { getFlag: () => undefined },
  }
}

interface StatusCall {
  key: string
  text: string | undefined
}

function sessionCtx(sessionId: string, branch: () => unknown[], onStatus: (call: StatusCall) => void) {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: branch,
    },
    ui: {
      setStatus(key: string, text: string | undefined) {
        onStatus({ key, text })
      },
    },
  }
}

function assistantToolCall(id: string, name: string, args: Record<string, unknown>): unknown {
  return {
    type: "message",
    message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
  }
}

function toolResult(callId: string, toolName: string, text: string, details?: Record<string, unknown>): unknown {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName,
      content: [{ type: "text", text }],
      ...(details === undefined ? {} : { details }),
    },
  }
}

function customMessage(customType: string, text: string, details?: unknown): unknown {
  return {
    type: "custom_message",
    customType,
    content: [{ type: "text", text }],
    ...(details === undefined ? {} : { details }),
  }
}

function backgroundStart(): unknown[] {
  return [
    assistantToolCall("call-1", "bash", { command: "npm test", run_in_background: true }),
    toolResult("call-1", "bash", "Command running in background with ID: bash_162"),
  ]
}

const FINISHED = "<system-reminder>Background terminal session bash_162 finished: completed (exit code 0).</system-reminder>"
const KILLED = "<system-reminder>Background terminal session bash_162 finished: killed (exit code 0).</system-reminder>"

async function settle(pi: FakeExtensionAPI, ctx: unknown): Promise<void> {
  await pi.dispatch("agent_settled", {}, ctx)
}

describe("omo-senpi background-status component", () => {
  it("#given a started background bash session #when the agent settles #then the footer counts it", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = backgroundStart()
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))

    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: "⚙ 1 background task" })
  })

  it("#given a counted session #when its terminal finish notification lands #then the footer line clears", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = backgroundStart()
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))
    await settle(pi, ctx)

    branch.push(customMessage("senpi-terminal:notification", FINISHED))
    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: undefined })
  })

  it("#given two live sessions #when the agent settles #then the footer line is plural", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = [
      ...backgroundStart(),
      assistantToolCall("call-2", "bash", { command: "npm run lint", run_in_background: true }),
      toolResult("call-2", "bash", "Command running in background with ID: bash_170"),
    ]
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))

    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: "⚙ 2 background tasks" })
  })

  it("#given a foreground bash call #when the agent settles #then nothing is counted", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = [
      assistantToolCall("call-1", "bash", { command: "npm test" }),
      toolResult("call-1", "bash", "all green"),
    ]
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))

    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: undefined })
  })

  it("#given a detached eval cell #when it completes #then the footer counts it once and clears", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = [
      assistantToolCall("call-5ac", "eval", { code: "await long()" }),
      toolResult("call-5ac", "eval", "detached", { cells: [{ code: "await long()", output: "", status: "detached" }] }),
    ]
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))
    await settle(pi, ctx)
    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: "⚙ 1 background task" })

    branch.push(
      customMessage(
        "senpi-codemode:notification",
        "<system-reminder>Detached eval cell call-5ac (js) completed</system-reminder>",
      ),
    )
    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: undefined })
  })

  it("#given a finish wrapped in an omo-senpi:wake notification #when unwrapped #then the session clears", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = [
      ...backgroundStart(),
      {
        type: "custom_message",
        customType: "omo-senpi:wake",
        content: `prefix ${FINISHED} suffix`,
        details: [{ customType: "senpi-terminal:notification", contentRange: [7, 7 + FINISHED.length] }],
      },
    ]
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))

    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: undefined })
  })

  it("#given a killed background session #when the kill notification lands #then the footer clears", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = [...backgroundStart(), customMessage("senpi-terminal:notification", KILLED)]
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))

    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: undefined })
  })

  it("#given a context without a usable ui #when events arrive #then the component degrades silently", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const branch = backgroundStart()
    const ctx = { sessionManager: { getSessionId: () => "s1", getBranch: () => branch } }

    await expect(settle(pi, ctx)).resolves.toBeUndefined()
  })

  it("#given a branch that shrank below the scan cursor #when a new start lands #then the tracker rebuilds instead of keeping phantom ids", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const calls: StatusCall[] = []
    const branch = backgroundStart()
    const ctx = sessionCtx("s1", () => branch, (call) => calls.push(call))
    await settle(pi, ctx)
    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: "⚙ 1 background task" })

    branch.length = 0
    branch.push(...backgroundStart())
    await settle(pi, ctx)

    expect(calls.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: "⚙ 1 background task" })
  })

  it("#given two sessions #when only one runs background work #then the other session's footer stays clear", async () => {
    const pi = new FakeExtensionAPI()
    await createBackgroundStatusComponent().register(pi, createTestContext())
    const busy: StatusCall[] = []
    const idle: StatusCall[] = []
    const busyCtx = sessionCtx("busy", () => backgroundStart(), (call) => busy.push(call))
    const idleCtx = sessionCtx("idle", () => [], (call) => idle.push(call))

    await settle(pi, busyCtx)
    await settle(pi, idleCtx)

    expect(busy.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: "⚙ 1 background task" })
    expect(idle.at(-1)).toEqual({ key: BACKGROUND_STATUS_KEY, text: undefined })
  })
})

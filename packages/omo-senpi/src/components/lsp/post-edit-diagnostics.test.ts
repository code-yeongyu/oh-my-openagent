import { describe, expect, it, spyOn } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { LspClient } from "@oh-my-opencode/lsp-core/lsp/client"
import { getLspManager } from "@oh-my-opencode/lsp-core/lsp/manager"
import {
  contextFor,
  createTypescriptProjects,
  installTypescript,
} from "@oh-my-opencode/lsp-core/lsp/typescript-project-test-support"
import { runWithRequestContext } from "@oh-my-opencode/lsp-core/request-context"
import { executeLspDiagnostics } from "@oh-my-opencode/lsp-core/tools"
import type { PostEditDiagnosticsOutcome } from "@oh-my-opencode/lsp-core/post-edit"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { createLspComponent } from "./index"
import { createLspPostEditSessionState, handlePostEditDiagnosticsToolResult } from "./post-edit-runtime"

interface WidgetCall {
  readonly key: string
  readonly content: readonly string[] | undefined
  readonly placement: "aboveEditor" | "belowEditor" | undefined
}

interface SessionContext {
  readonly sessionManager: {
    readonly getSessionId: () => string
  }
  readonly ui?: {
    readonly setWidget: (
      key: string,
      content: readonly string[] | undefined,
      options?: { placement?: "aboveEditor" | "belowEditor" },
    ) => void
  }
  readonly updateToolHookStatus?: (message: string) => void
}

interface TestContext {
  readonly pi: FakeExtensionAPI
  readonly ctx: ComponentContext
}

function setup(): TestContext {
  const pi = new FakeExtensionAPI()
  return {
    pi,
    ctx: {
      logger: { info() {}, warn() {}, error() {} },
      config: {
        getFlag(name) {
          return pi.getFlag(name)
        },
      },
    },
  }
}

describe("omo-senpi lsp post-edit diagnostics", () => {
  for (const severity of [undefined, 2, 1]) {
    const previous = severity === undefined ? "empty" : severity === 2 ? "warning-only" : "error"
    it(`preserves the caveat and only requests fixes for matching errors after an unconfirmed ${previous} report (#9271)`, async () => {
      const projects = createTypescriptProjects("senpi-post-edit-")
      const cwd = projects.makeProject()
      const file = join(cwd, "file.ts")
      writeFileSync(file, "const value = 1")
      installTypescript(join(cwd, "node_modules"), 7)
      const caveat = "The previous report may not reflect this edit."
      const client = new LspClient(cwd, { id: "fixture", command: [], extensions: [".ts"], priority: 0 })
      const position = { line: 0, character: 0 }
      spyOn(client, "diagnostics").mockResolvedValue({
        items:
          severity === undefined
            ? []
            : [{ severity, message: "previous diagnostic", range: { start: position, end: position } }],
        unconfirmed: { kind: "not_republished", message: caveat },
      })
      const acquire = spyOn(getLspManager(), "getClient").mockResolvedValue(client)
      try {
        const { pi, ctx } = setup()
        pi.cwd = cwd
        createLspComponent({
          callDaemonTool: async (_name, args) =>
            runWithRequestContext(contextFor(cwd), () => executeLspDiagnostics(args)),
        }).register(pi, ctx)

        const result = await pi.dispatch("tool_result", mutationEvent(file), sessionContext("s"))
        const feedback = JSON.stringify(result)
        expect(feedback).toContain(caveat)
        expect(feedback.includes("previous diagnostic")).toBe(severity === 1)
        expect(feedback.includes("please fix")).toBe(severity === 1)
      } finally {
        acquire.mockRestore()
        projects.cleanup()
      }
    })
  }

  it("reports a freshness timeout without asking the model to fix the edited file (#9271)", async () => {
    const message = "The server has not published diagnostics for this edit."
    const { pi, ctx } = setup()
    createLspComponent({
      callDaemonTool: async () => ({
        content: [{ type: "text", text: message }],
        details: { errorKind: "freshness_timeout" },
      }),
    }).register(pi, ctx)

    const result = await pi.dispatch("tool_result", mutationEvent("src/file.ts"), sessionContext("s"))
    const feedback = JSON.stringify(result)
    expect(feedback).toContain(message)
    expect(feedback).not.toContain("please fix")
  })

  it("#given a session pi cwd #when the real LSP component handles a mutation #then default post-edit diagnostics use that cwd", async () => {
    const sessionCwd = "/session/project"
    const calls: Array<{ name: string; cwd?: string }> = []
    const test = setup()
    test.pi.cwd = sessionCwd

    createLspComponent({
      callDaemonTool: async (name, _args, options) => {
        calls.push({ name, cwd: options?.cwd })
        return { content: [{ type: "text", text: "No diagnostics found" }] }
      },
    }).register(test.pi, test.ctx)

    await test.pi.dispatch("tool_result", mutationEvent("src/file.ts"), sessionContext("session-1"))

    expect(calls).toEqual([{ name: "lsp_diagnostics", cwd: sessionCwd }])
  })

  it("#given the daemon has no server for an extensionless file #when a write tool result arrives #then it stays as silent as any other unconfigured extension", async () => {
    // given
    const test = setup()
    createLspComponent({
      callDaemonTool: async (_name, args) => {
        const extension = String((args as { filePath: string }).filePath).endsWith(".xyz") ? ".xyz" : ""
        return {
          content: [{ type: "text", text: `No LSP server configured for extension: ${extension}` }],
          details: { availability: { kind: "not_configured", extension } },
        }
      },
    }).register(test.pi, test.ctx)

    // when
    const unconfigured = await test.pi.dispatch(
      "tool_result",
      mutationEvent("scripts/probe.xyz"),
      sessionContext("session-1"),
    )
    const extensionless = await test.pi.dispatch(
      "tool_result",
      mutationEvent("scripts/probe"),
      sessionContext("session-1"),
    )

    // then
    expect(extensionless).toEqual(unconfigured)
  })

  it("#given post-edit diagnostics with errors #when a write tool result arrives #then model-visible diagnostics are injected", async () => {
    // given
    const event = mutationEvent("src/broken.ts")
    const widgetCalls: WidgetCall[] = []

    // when
    const result = await handlePostEditDiagnosticsToolResult(
      event,
      {
        ui: {
          setWidget(
            key: string,
            content: readonly string[] | undefined,
            options?: { placement?: "aboveEditor" | "belowEditor" },
          ) {
            widgetCalls.push({ key, content, placement: options?.placement })
          },
        },
      },
      async () => "error[typescript] (2322) at 1:13: broken",
    )

    // then
    expect(result?.content?.at(-1)).toEqual({
      type: "text",
      text: "\n\nLSP errors detected in src/broken.ts, please fix:\nerror[typescript] (2322) at 1:13: broken",
    })
    expect(widgetCalls).toEqual([{ key: "omo-senpi-lsp", content: undefined, placement: "belowEditor" }])
  })

  it("#given many mutated files #when post-edit diagnostics run #then shared orchestration dedupes, bounds concurrency, preserves order, and isolates failures", async () => {
    // given
    let active = 0
    let maxActive = 0
    const calls: string[] = []
    const event = {
      type: "tool_result",
      toolCallId: "edit-1",
      toolName: "edit",
      input: {
        filePaths: ["src/a.ts", "src/b.ts", "src/a.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"],
      },
      content: [{ type: "text", text: "Edited files." }],
      isError: false,
    }

    // when
    const result = await handlePostEditDiagnosticsToolResult(
      event,
      sessionContext("parent-session"),
      async (filePath) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        calls.push(filePath)
        await Promise.resolve()
        active -= 1
        if (filePath === "src/c.ts") throw new Error("server exploded")
        if (filePath === "src/e.ts") return "No diagnostics found"
        return `diagnostic for ${filePath}`
      },
      createLspPostEditSessionState(),
    )

    // then
    expect(calls).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"])
    expect(maxActive).toBe(4)
    expect(result?.content?.slice(1)).toEqual([
      { type: "text", text: "\n\nLSP errors detected in src/a.ts, please fix:\ndiagnostic for src/a.ts" },
      { type: "text", text: "\n\nLSP errors detected in src/b.ts, please fix:\ndiagnostic for src/b.ts" },
      { type: "text", text: "\n\nLSP errors detected in src/c.ts, please fix:\nserver exploded" },
      { type: "text", text: "\n\nLSP errors detected in src/d.ts, please fix:\ndiagnostic for src/d.ts" },
      { type: "text", text: "\n\nLSP errors detected in src/f.ts, please fix:\ndiagnostic for src/f.ts" },
    ])
  })

  it("#given post-edit sessions #when session events fire #then only that session cache resets or deletes", async () => {
    // given
    const calls: string[] = []
    const responses = new Map<string, PostEditDiagnosticsOutcome>([
      ["parent.foo", { kind: "not_configured", extension: ".foo" }],
      ["child.foo", { kind: "not_configured", extension: ".foo" }],
    ])
    const test = setup()
    createLspComponent({
      postEdit: {
        runDiagnostics: async (filePath) => {
          calls.push(filePath)
          return responses.get(filePath) ?? "No diagnostics found"
        },
      },
    }).register(test.pi, test.ctx)

    // when
    await test.pi.dispatch("session_start", {}, sessionContext("parent-session"))
    await test.pi.dispatch("tool_result", mutationEvent("parent.foo"), sessionContext("parent-session"))
    responses.set("parent.foo", "parent diagnostic after reset")
    await test.pi.dispatch("session_start", {}, sessionContext("parent-session"))
    await test.pi.dispatch("tool_result", mutationEvent("parent.foo"), sessionContext("parent-session"))
    await test.pi.dispatch("tool_result", mutationEvent("child.foo"), sessionContext("child-session"))
    await test.pi.dispatch("session_compact", {}, sessionContext("parent-session"))
    await test.pi.dispatch("tool_result", mutationEvent("parent.foo"), sessionContext("parent-session"))
    await test.pi.dispatch("tool_result", mutationEvent("child.foo"), sessionContext("child-session"))
    await test.pi.dispatch("session_shutdown", {}, sessionContext("parent-session"))
    await test.pi.dispatch("tool_result", mutationEvent("parent.foo"), sessionContext("parent-session"))

    // then
    expect(calls).toEqual(["parent.foo", "child.foo", "parent.foo", "parent.foo"])
  })

  it("#given a context with updateToolHookStatus #when post-edit diagnostics run #then the live status label is reported", async () => {
    // given
    const statuses: string[] = []

    // when
    await handlePostEditDiagnosticsToolResult(
      mutationEvent("src/clean.ts"),
      {
        updateToolHookStatus(message: string) {
          statuses.push(message)
        },
      },
      async () => "No diagnostics found",
    )

    // then
    expect(statuses).toEqual(["(OmO) Checking LSP Diagnostics"])
  })

  it("#given a non-mutation tool result #when the post-edit handler runs #then no live status is reported", async () => {
    // given
    const statuses: string[] = []

    // when
    await handlePostEditDiagnosticsToolResult(
      {
        type: "tool_result",
        toolCallId: "bash-1",
        toolName: "bash",
        input: { command: "ls" },
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      {
        updateToolHookStatus(message: string) {
          statuses.push(message)
        },
      },
      async () => "No diagnostics found",
    )

    // then
    expect(statuses).toEqual([])
  })

  it("#given post-edit diagnostics are clean #when a write tool result arrives #then no diagnostics are injected", async () => {
    // when
    const result = await handlePostEditDiagnosticsToolResult(
      mutationEvent("src/clean.ts"),
      undefined,
      async () => "No diagnostics found",
    )

    // then
    expect(result).toBeUndefined()
  })
})

function sessionContext(sessionId: string): SessionContext {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
    },
  }
}

function mutationEvent(path: string): {
  readonly type: "tool_result"
  readonly toolCallId: string
  readonly toolName: "write"
  readonly input: { readonly path: string }
  readonly content: readonly { readonly type: "text"; readonly text: string }[]
  readonly isError: false
} {
  return {
    type: "tool_result",
    toolCallId: `write-${path}`,
    toolName: "write",
    input: { path },
    content: [{ type: "text", text: "Wrote file successfully." }],
    isError: false,
  }
}

import type { PluginInput } from "@opencode-ai/plugin"
import { describe, expect, mock, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createToolExecuteAfterHandler } from "./tool-execute-after"
import { createToolExecuteBeforeHandler } from "./tool-execute-before"
import type { SessionState } from "./types"

describe("Atlas caller resolution", () => {
  const sessionID = "ses_parent"
  const lookup: [string][] = [[sessionID]]
  const skip: [string][] = []

  for (const [tool, metadata, beforeCalls, afterCalls] of [
    ["read", {}, skip, skip],
    ["bash", {}, skip, skip],
    ["lsp_diagnostics", {}, skip, skip],
    ["write", {}, lookup, lookup],
    ["edit", {}, lookup, lookup],
    ["hashline_edit", {}, lookup, lookup],
    ["task", {}, lookup, lookup],
    ["plugin_tool", { sessionId: "ses_child" }, skip, lookup],
  ] as const) {
    test(`limits caller lookups to the phases that need them for ${tool}`, async () => {
      // given
      const input = { tool, sessionID, callID: "call_1" }
      const state: SessionState = { promptFailureCount: 0, iterationsSinceLastToolProgress: 2 }
      const ctx = unsafeTestValue<PluginInput>({})
      const shared = { ctx, pendingFilePaths: new Map(), pendingTaskRefs: new Map() }
      const beforeCaller = mock(async (_id: string | undefined) => false)
      const afterCaller = mock(async (_id: string | undefined) => false)
      const before = createToolExecuteBeforeHandler({ ...shared, isCallerOrchestrator: beforeCaller })
      const after = createToolExecuteAfterHandler({
        ...shared,
        isCallerOrchestrator: afterCaller,
        autoCommit: false,
        getState: () => state,
      })

      // when
      await before(input, { args: {} })
      await after(input, { title: "done", output: "ok", metadata })

      // then
      expect(beforeCaller.mock.calls).toEqual(beforeCalls)
      expect(afterCaller.mock.calls).toEqual(afterCalls)
      if (tool === "bash") expect(state.iterationsSinceLastToolProgress).toBe(0)
    })
  }
})

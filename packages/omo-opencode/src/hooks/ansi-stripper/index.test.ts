import { describe, expect, test } from "bun:test"
import type { Part } from "@opencode-ai/sdk"

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createAnsiStripperHook, type AnsiStripperMessage } from "./index"

function completedToolPart(output: string): Part {
  return unsafeTestValue<Part>({
    id: "prt_tool",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "tool",
    callID: "call_1",
    tool: "bash",
    state: {
      status: "completed",
      input: {},
      output,
      title: "bash",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  })
}

function errorToolPart(error: string): Part {
  return unsafeTestValue<Part>({
    id: "prt_tool_error",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "tool",
    callID: "call_2",
    tool: "bash",
    state: {
      status: "error",
      input: {},
      error,
      time: { start: 1, end: 2 },
    },
  })
}

function textPart(text: string): Part {
  return unsafeTestValue<Part>({
    id: "prt_text",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "text",
    text,
  })
}

function runHook(messages: AnsiStripperMessage[]): void {
  const hook = createAnsiStripperHook()
  hook["experimental.chat.messages.transform"]?.({}, { messages })
}

describe("ansi-stripper", () => {
  test("#given a completed tool result with SGR, cursor and OSC sequences #when messages are transformed #then the visible text stays and every escape sequence is removed", () => {
    // given
    const output =
      "\x1b[35m◒\x1b[39m Cloning repository...\x1b[999D\x1b[J\n\x1b]0;npm install\x07Done \x1b[1;32mok\x1b[0m"
    const message: AnsiStripperMessage = { parts: [completedToolPart(output)] }

    // when
    runHook([message])

    // then
    const state = message.parts[0]
    expect(state.type).toBe("tool")
    if (state.type !== "tool" || state.state.status !== "completed") {
      throw new Error("expected a completed tool part")
    }
    expect(state.state.output).toBe("◒ Cloning repository...\nDone ok")
    expect(state.state.output).not.toContain("\x1b")
  })

  test("#given a failed tool result with escape sequences #when messages are transformed #then the error text is stripped", () => {
    // given
    const message: AnsiStripperMessage = { parts: [errorToolPart("\x1b[31mfailed\x1b[0m")] }

    // when
    runHook([message])

    // then
    const state = message.parts[0]
    expect(state.type).toBe("tool")
    if (state.type !== "tool" || state.state.status !== "error") {
      throw new Error("expected a failed tool part")
    }
    expect(state.state.error).toBe("failed")
  })

  test("#given an assistant text part that contains an escape sequence #when messages are transformed #then non-tool content is left untouched", () => {
    // given
    const original = "example: \x1b[31mred\x1b[0m"
    const message: AnsiStripperMessage = { parts: [textPart(original)] }

    // when
    runHook([message])

    // then
    const part = message.parts[0]
    expect(part.type).toBe("text")
    if (part.type !== "text") {
      throw new Error("expected a text part")
    }
    expect(part.text).toBe(original)
  })

  test("#given a running tool part #when messages are transformed #then it is left untouched", () => {
    // given
    const part = unsafeTestValue<Part>({
      id: "prt_running",
      sessionID: "ses_1",
      messageID: "msg_1",
      type: "tool",
      callID: "call_3",
      tool: "bash",
      state: { status: "running", input: {}, time: { start: 1 } },
    })
    const message: AnsiStripperMessage = { parts: [part] }

    // when
    runHook([message])

    // then
    expect(message.parts[0]).toBe(part)
    expect(part.type).toBe("tool")
    if (part.type !== "tool") {
      throw new Error("expected a tool part")
    }
    expect(part.state.status).toBe("running")
  })
})

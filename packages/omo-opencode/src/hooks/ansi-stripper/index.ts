import type { Part } from "@opencode-ai/sdk"

import { stripAnsi } from "../../shared/strip-ansi"

export type AnsiStripperMessage = {
  parts: Part[]
}

type AnsiStripperOutput = {
  messages: AnsiStripperMessage[]
}

export type AnsiStripperHook = {
  "experimental.chat.messages.transform"?: (input: Record<string, never>, output: AnsiStripperOutput) => void
}

function stripAnsiFromToolPart(part: Part): void {
  if (part.type !== "tool") {
    return
  }

  if (part.state.status === "completed") {
    part.state.output = stripAnsi(part.state.output)
  } else if (part.state.status === "error") {
    part.state.error = stripAnsi(part.state.error)
  }
}

export function createAnsiStripperHook(): AnsiStripperHook {
  return {
    "experimental.chat.messages.transform": (_input, output): void => {
      for (const message of output.messages) {
        for (const part of message.parts) {
          stripAnsiFromToolPart(part)
        }
      }
    },
  }
}

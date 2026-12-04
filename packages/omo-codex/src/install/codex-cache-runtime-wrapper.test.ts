import { describe, expect, it } from "bun:test"
import { windowsRuntimeWrapper } from "./codex-cache-runtime-wrapper"

const binDir = "C:\\Users\\dev\\.codex\\bin"
const wrapper = windowsRuntimeWrapper(
  "omo",
  "C:\\Users\\dev\\.codex\\cli\\omo.js",
  "C:\\Users\\dev\\.codex",
  binDir,
  "C:\\Users\\dev\\.codex\\cli\\omo-node.js",
)
const lines = wrapper.split("\r\n")

describe("windowsRuntimeWrapper", () => {
  it("#given exits inside parenthesized blocks #when the child fails #then the wrapper returns the child's exit code", () => {
    // %ERRORLEVEL% inside a ( ... ) block expands when the block is parsed, before the child runs.
    let depth = 0
    const staleExits: string[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === ")") depth -= 1
      if (depth > 0 && trimmed.includes("%ERRORLEVEL%")) staleExits.push(trimmed)
      if (trimmed.endsWith("(")) depth += 1
    }
    expect(wrapper).toContain("setlocal EnableExtensions EnableDelayedExpansion")
    expect(staleExits).toEqual([])
    expect(wrapper).toContain("exit /b !ERRORLEVEL!")
  })
})

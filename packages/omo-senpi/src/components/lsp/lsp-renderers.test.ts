import { describe, expect, it } from "bun:test"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext, ComponentLogger } from "../../extension/types"
import { renderDiagnosticsResult } from "./adapter/renderers-diagnostics"
import { createLspComponent } from "./index"

const EXPECTED_TOOL_NAMES = [
  "lsp_diagnostics",
  "lsp_find_references",
  "lsp_goto_definition",
  "lsp_prepare_rename",
  "lsp_rename",
  "lsp_symbols",
] as const

class TestLogger implements ComponentLogger {
  info(_message: string, _details?: unknown): void {}
  warn(_message: string, _details?: unknown): void {}
  error(_message: string, _details?: unknown): void {}
}

function registerTools(): FakeExtensionAPI {
  const pi = new FakeExtensionAPI()
  const ctx: ComponentContext = {
    logger: new TestLogger(),
    config: {
      getFlag(name) {
        return pi.getFlag(name)
      },
    },
  }
  createLspComponent().register(pi, ctx)
  return pi
}

describe("omo-senpi lsp TUI renderers", () => {
  it("#given registered LSP tools #when the TUI renders tool activity #then every tool exposes custom call and result renderers", () => {
    // given / when
    const pi = registerTools()

    // then
    for (const name of EXPECTED_TOOL_NAMES) {
      const tool = pi.tools.find((candidate) => candidate["name"] === name)
      if (!tool) throw new Error(`${name} was not registered`)
      expect(typeof tool["renderCall"]).toBe("function")
      expect(typeof tool["renderResult"]).toBe("function")
    }
  })
})

for (const mode of ["file", "directory"] as const) {
  it(`warns about an unconfirmed empty ${mode} result in both views`, () => {
    const message = "Earlier diagnostics for a.ts may not reflect this edit."
    const details = {
      mode,
      filePath: mode === "file" ? "a.ts" : ".",
      severity: "all" as const,
      diagnostics: [],
      totalDiagnostics: 0,
      truncated: false,
      ...(mode === "file"
        ? { unconfirmed: message }
        : { unconfirmedFiles: [{ file: "a.ts", kind: "not_republished" as const, message }] }),
    }
    for (const expanded of [false, true]) {
      const result = renderDiagnosticsResult(
        { details, content: [{ type: "text", text: message }] },
        { expanded },
        { fg: (color, text) => `${color} ${text}` },
      )
      expect(result.text).toContain("warning")
      expect(result.text).not.toContain("success")
      if (expanded) expect(result.text).toContain(message)
    }
  })
}

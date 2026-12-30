import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it, spyOn } from "bun:test"

import { ControlledClock } from "../lsp/controlled-clock-test-support.js"
import { getLspManager } from "../lsp/manager.js"
import { contextFor, installTypescript } from "../lsp/typescript-project-test-support.js"
import { createWorkspaceEditTestHarness, diagnostic } from "../lsp/workspace-apply-edit-test-support.js"
import { runWithRequestContext } from "../request-context.js"
import { executeLspDiagnostics } from "./diagnostics.js"

const harness = createWorkspaceEditTestHarness()
afterEach(harness.cleanup)

for (const previous of [[], [diagnostic("earlier problem")]]) {
  it(`marks a directory result unconfirmed after an edit with ${previous.length} previously published diagnostics`, async () => {
    const clock = new ControlledClock()
    const { client, workspace } = await harness.makeClient(
      { publishDiagnostics: [{ trigger: "didOpen", version: 1, diagnostics: previous }] },
      { timerProvider: clock, diagnosticsFreshnessTimeoutMs: 300 },
    )
    const directory = join(workspace, "src")
    const file = join(directory, "edited.ts")
    mkdirSync(directory)
    writeFileSync(file, "const before = 1\n")
    expect(await client.diagnostics(file)).toEqual({ items: previous })

    // Route the real directory tool back to the same warm client and its controlled clock.
    writeFileSync(join(workspace, "package.json"), "{}")
    installTypescript(join(workspace, "node_modules"), 7)
    const acquire = spyOn(getLspManager(), "getClient").mockResolvedValue(client)
    try {
      writeFileSync(file, "const after = 2\n")
      const pending = runWithRequestContext(contextFor(workspace), () =>
        executeLspDiagnostics({ filePath: directory, severity: "all" }),
      )
      await Promise.race([clock.waitForTimer(300), pending])
      clock.advanceBy(300)
      const result = await pending
      const output = result.content[0]?.text
      expect(output).toContain(`Total diagnostics: ${previous.length}`)
      expect(output).toContain(file)
      expect(output).toContain("may not reflect")
      if (previous.length) expect(output).toContain("earlier problem")
      expect(result.details).toMatchObject({
        mode: "directory",
        fileFailures: [],
        unconfirmedFiles: [{ file, kind: "not_republished", message: expect.stringContaining("may not reflect") }],
      })
    } finally {
      acquire.mockRestore()
    }
  })
}

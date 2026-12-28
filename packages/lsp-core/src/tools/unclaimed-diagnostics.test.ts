import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { parseLspRequestContext, runWithRequestContext } from "../request-context"
import { executeLspDiagnostics, unclaimedFileDiagnostics } from "./diagnostics"

const tempDirectories: string[] = []

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function inProject<T>(files: readonly string[], run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "lsp-core-unclaimed-"))
  tempDirectories.push(root)
  for (const file of files) writeFileSync(join(root, file), "")
  mkdirSync(join(root, "src"))
  const context = parseLspRequestContext({
    cwd: root,
    projectConfigPaths: [join(root, ".codex", "lsp-client.json")],
    userConfigPath: join(root, "home", ".codex", "lsp-client.json"),
    installDecisionsPath: join(root, "home", ".codex", "lsp-install-decisions.json"),
    capabilities: { installDecisionTool: false },
  })
  return runWithRequestContext(context, () => run(root))
}

describe("unclaimedFileDiagnostics", () => {
  it("#given a file whose extension no server claims #when answered without a client #then the answer equals the tool's own", async () => {
    await inProject(["release.flag"], async (root) => {
      const params = { filePath: join(root, "release.flag"), severity: "error" }

      expect(unclaimedFileDiagnostics(params)).toEqual(await executeLspDiagnostics(params))
    })
  })

  it("#given a claimed file, a directory, or no path #when asked #then it defers to the tool", () => {
    inProject(["module.ts"], (root) => {
      expect(unclaimedFileDiagnostics({ filePath: join(root, "module.ts") })).toBeUndefined()
      expect(unclaimedFileDiagnostics({ filePath: join(root, "src") })).toBeUndefined()
      expect(unclaimedFileDiagnostics({})).toBeUndefined()
    })
  })
})

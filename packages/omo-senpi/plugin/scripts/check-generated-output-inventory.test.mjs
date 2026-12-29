import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { checkGeneratedOutputInventory } from "./check-generated-output-inventory.mjs"

describe("checkGeneratedOutputInventory", () => {
  test("#given a build layout without Git #when its declared outputs are checked #then they pass", () => {
    const root = mkdtempSync(join(tmpdir(), "omo-output-no-git-"))
    try {
      const plugin = join(root, "packages", "omo-senpi", "plugin")
      const outputs = [
        join(plugin, "extensions", "omo-claude-code.js"),
        join(plugin, "extensions", "mcp-seed-catalogs.json"),
        join(plugin, "runtime", "omo-sdk", "chunk-ah96wh9z-dX84b7qM9_aM_2Pv.js"),
      ]
      expect(checkGeneratedOutputInventory(root, outputs)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a file in the handwritten DAG runtime #when a build emits it #then it is reported undeclared", () => {
    const root = tmpdir()
    const output = join(root, "packages", "omo-senpi", "plugin", "runtime", "dag", "sdk.js")
    expect(checkGeneratedOutputInventory(root, [output])).toEqual({ ok: false, reason: "undeclared-output", output })
  })

  test("#given an output outside the repository #when checked #then it is refused", () => {
    const root = join(tmpdir(), "checkout")
    expect(() => checkGeneratedOutputInventory(root, [join(root, "..", "outside.mjs")])).toThrow(/outside the repository/)
  })
})

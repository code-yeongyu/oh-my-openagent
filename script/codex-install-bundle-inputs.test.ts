import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { buildCodexInstaller } from "./build-codex-install"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))

function harnessIds(source: string): string | undefined {
  return /OMO_CONFIG_HARNESS_IDS = (\[[^\]]*\])/.exec(source)?.[1]
}

describe("the generated Codex installer bundle tracks its transitive inputs", () => {
  // The bundle INLINES workspace dependencies, but the freshness digest walks only
  // packages/omo-codex/src/install. omo#8620 renamed the harness ids in omo-config-core, the
  // inlined copy went stale, and the existing guard still reported the bundle current.
  test("#given a fresh generated bundle #when its inlined harness ids are read #then they match the current config source", async () => {
    // given
    const outputRoot = mkdtempSync(join(tmpdir(), "codex-installer-inputs-"))
    try {
      const bundlePath = join(outputRoot, "install-dist", "install-local.mjs")
      await buildCodexInstaller({ outputPath: bundlePath })
      const bundle = readFileSync(bundlePath, "utf8")
      const source = readFileSync(join(repositoryRoot, "packages/omo-config-core/src/schema/harness.ts"), "utf8")

      // when
      const bundled = harnessIds(bundle)
      const current = harnessIds(source)

      // then
      expect(current).toBeDefined()
      expect(bundled).toBe(current)
    } finally {
      rmSync(outputRoot, { recursive: true, force: true })
    }
  })
})

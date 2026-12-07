import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  buildCodexInstaller,
  bundledWorkspaceSources,
  digestCodexInstallerSources,
  parseCodexInstallerArtifact,
} from "./build-codex-install"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const publicEntrypoint = "packages/omo-codex/scripts/install-local.mjs"

describe("fresh Codex installer bundle", () => {
  test("#given current installer sources #when a clean Node bundle is generated #then its marker, source digest, and package entry are valid", async () => {
    // given
    const outputRoot = mkdtempSync(join(tmpdir(), "codex-installer-freshness-"))
    try {
      const bundlePath = join(outputRoot, "packages/omo-codex/scripts/install-dist/install-local.mjs")
      const entrypointPath = join(outputRoot, publicEntrypoint)
      await buildCodexInstaller({ outputPath: bundlePath })
      copyFileSync(join(repositoryRoot, publicEntrypoint), entrypointPath)
      const bundle = readFileSync(bundlePath, "utf8")
      const artifact = parseCodexInstallerArtifact(bundle)

      // when
      const bodyDigest = createHash("sha256")
        .update(artifact?.body ?? "")
        .digest("hex")
      const currentSourceDigest = await digestCodexInstallerSources(bundledWorkspaceSources(bundle))
      const node = Bun.spawnSync([process.execPath, entrypointPath, "--help"], {
        cwd: outputRoot,
        env: { ...process.env, CODEX_HOME: join(outputRoot, "codex-home") },
        stdout: "pipe",
        stderr: "pipe",
      })

      // then
      expect(artifact).toBeDefined()
      expect(artifact?.bodyDigest).toBe(bodyDigest)
      expect(artifact?.sourceDigest).toBe(currentSourceDigest)
      expect(node.exitCode).toBe(0)
      expect(node.stdout.toString().length).toBeGreaterThan(0)
      expect(node.stderr.toString()).toBe("")
    } finally {
      rmSync(outputRoot, { recursive: true, force: true })
    }
  })
})

import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildRuntimeManifest, collectStagedFiles } from "../../../script/build-omo-binary"
import { bundledShellRelPaths, stageBundledShell } from "../../../script/bundled-shell-sidecar"
import { removeTreeSync } from "../../../test-support/remove-tree"
import { provisionEmbeddedRuntime, type EmbeddedFile } from "../compile-runtime"

// The promise is read from the pinned senpi, not from what is installed: once senpi depends on the shell packages
// this runs on every Windows host, and a missing fixture or package fails it instead of skipping it.
const target = `windows-${process.arch}`
const promised = process.platform === "win32" && bundledShellRelPaths(target).length > 0

describe.skipIf(!promised)("bundled shell on Windows", () => {
  test("the provisioned bash.exe runs a command", async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-bundled-shell-windows-"))
    try {
      const stage = join(root, "omo-runtime")
      stageBundledShell(target, stage)
      const manifest = await buildRuntimeManifest(stage, { omoAiVersion: "0.0.0-test", enginePin: "0.0.0-test" })
      const embedded = collectStagedFiles(stage).map((relPath): EmbeddedFile =>
        Object.assign(new Blob([readFileSync(join(stage, relPath))]), { name: `omo-runtime/${relPath}` }),
      )
      const runtime = join(root, "runtime")
      await provisionEmbeddedRuntime({ ...manifest, entries: [...manifest.entries] }, embedded, runtime)

      const bash = join(runtime, "native", "shell", `win32-${process.arch}`, "bash.exe")
      const child = Bun.spawn([bash, "-c", "echo ok"], { stdout: "pipe", stderr: "pipe", timeout: 15_000 })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])

      expect({ stdout: stdout.trim(), stderr, exitCode }).toEqual({ stdout: "ok", stderr: "", exitCode: 0 })
    } finally {
      removeTreeSync(root)
    }
  })
})

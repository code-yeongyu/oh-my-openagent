import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import test, { afterEach } from "node:test"
import { fileURLToPath } from "node:url"

import { createCodexInstallSandbox, disposeCodexInstallSandboxes } from "./install-test-fixtures.mjs"

afterEach(disposeCodexInstallSandboxes)

test(
  "#given direct bun global lazycodex bin #when running update dry-run #then prints bun global update command",
  { skip: process.platform === "win32" },
  () => {
    // given
    const sandbox = createCodexInstallSandbox("bun-global")
    const tempHome = sandbox.dir("lazycodex-bun-global-bin-home")
    const binDir = join(tempHome, ".bun", "bin")
    const binPath = join(binDir, "lazycodex-ai")
    mkdirSync(binDir, { recursive: true })

    try {
      // bun links a global bin to the package's own entry
      symlinkSync(fileURLToPath(new URL("./install-local.mjs", import.meta.url)), binPath)

      // when
      const output = execFileSync(process.execPath, [binPath, "--dry-run", "update"], {
        encoding: "utf8",
        env: {
          ...sandbox.spawnEnv(),
          HOME: tempHome,
          LAZYCODEX_CURRENT_VERSION: "1.0.0",
          LAZYCODEX_LATEST_VERSION: "1.0.1",
        },
      }).trim()

      // then
      assert.equal(
        output,
        "bun update -g lazycodex-ai@latest\nnpx --yes lazycodex-ai@latest install --no-tui --codex-autonomous",
      )
    } finally {
      rmSync(tempHome, { recursive: true, force: true })
    }
  },
)

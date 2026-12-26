import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import test, { afterEach } from "node:test"
import { fileURLToPath } from "node:url"

import { createCodexInstallSandbox, disposeCodexInstallSandboxes } from "./install-test-fixtures.mjs"

afterEach(disposeCodexInstallSandboxes)

// Node runs the shipped installer, as it does for a user: Bun would find a `.cmd` file by itself and hide #17977.
const installer = fileURLToPath(new URL("./install-local.mjs", import.meta.url))
const windows = process.platform === "win32"

/** Runs `update` with an npm and npx of this test, installed the way npm installs its own: `.cmd` files on Windows. */
function update(npm) {
  const sandbox = createCodexInstallSandbox("lazycodex-update")
  const dir = sandbox.dir("npm-bin")
  mkdirSync(dir, { recursive: true })
  const ran = join(dir, "npx-ran.txt")
  const npx = windows ? `echo %*> "${ran}"` : `echo "$@" > '${ran}'`
  for (const [name, body] of Object.entries({ npm, npx })) {
    const file = join(dir, windows ? `${name}.cmd` : name)
    writeFileSync(file, windows ? `@echo off\r\n${body}\r\n` : `#!/bin/sh\n${body}\n`)
    chmodSync(file, 0o755)
  }
  const result = spawnSync(process.execPath, [installer, "update"], {
    encoding: "utf8",
    env: {
      ...sandbox.spawnEnv(),
      PATH: [dir, process.env.PATH].join(delimiter),
      LAZYCODEX_CURRENT_VERSION: "5.1.106",
      LAZYCODEX_LATEST_VERSION: "",
    },
  })
  return { ...result, installed: existsSync(ran) ? readFileSync(ran, "utf8").trim() : undefined }
}

test("#given a newer release on npm #when updating #then the version is looked up and the installer runs (#17977)", () => {
  const { status, installed, stdout, stderr } = update("echo 5.1.193")

  assert.equal(status, 0, stdout + stderr)
  assert.equal(installed, "--yes lazycodex-ai@latest install --no-tui --codex-autonomous")
})

test("#given an npm that fails #when updating #then the reason is named and nothing is installed", () => {
  const { status, installed, stdout } = update(windows ? "exit /b 7" : "exit 7")

  assert.equal(status, 1)
  assert.match(stdout, /exit code 7/)
  assert.equal(installed, undefined)
})

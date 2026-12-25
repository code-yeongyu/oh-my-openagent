import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

// Node runs the shipped installer, as it does for a user: Bun would find a `.cmd` file by itself and hide #17977.
const installer = fileURLToPath(new URL("./install-local.mjs", import.meta.url))
const windows = process.platform === "win32"

/** Runs `update` with an npm and npx of this test, installed the way npm installs its own: `.cmd` files on Windows. */
function update(t, npm) {
  const dir = mkdtempSync(join(tmpdir(), "lazycodex-update-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ran = join(dir, "npx-ran.txt")
  const npx = windows ? `echo %*> "${ran}"` : `echo "$@" > '${ran}'`
  for (const [name, body] of Object.entries({ npm, npx })) {
    const file = join(dir, windows ? `${name}.cmd` : name)
    writeFileSync(file, windows ? `@echo off\r\n${body}\r\n` : `#!/bin/sh\n${body}\n`)
    chmodSync(file, 0o755)
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"))
  const result = spawnSync(process.execPath, [installer, "update"], {
    encoding: "utf8",
    env: {
      ...env,
      PATH: [dir, process.env.PATH].join(delimiter),
      LAZYCODEX_CURRENT_VERSION: "5.1.106",
      LAZYCODEX_LATEST_VERSION: "",
    },
  })
  return { ...result, installed: existsSync(ran) ? readFileSync(ran, "utf8").trim() : undefined }
}

test("#given a newer release on npm #when updating #then the version is looked up and the installer runs (#17977)", (t) => {
  const { status, installed, stdout, stderr } = update(t, "echo 5.1.193")

  assert.equal(status, 0, stdout + stderr)
  assert.equal(installed, "--yes lazycodex-ai@latest install --no-tui --codex-autonomous")
})

test("#given an npm that fails #when updating #then the reason is named and nothing is installed", (t) => {
  const { status, installed, stdout } = update(t, windows ? "exit /b 7" : "exit 7")

  assert.equal(status, 1)
  assert.match(stdout, /exit code 7/)
  assert.equal(installed, undefined)
})

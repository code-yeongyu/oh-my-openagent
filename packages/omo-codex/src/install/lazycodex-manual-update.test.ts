/// <reference path="../../../../bun-test.d.ts" />

import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { runLazyCodexManualUpdate } from "./lazycodex-manual-update"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An environment whose npm and npx are scripts of this test, installed the way npm installs its own: `.cmd` on Windows. */
function fakeNpm(npm: { readonly posix: string; readonly win32: string }) {
  const dir = mkdtempSync(join(tmpdir(), "lazycodex-update-"))
  dirs.push(dir)
  const ran = join(dir, "npx-ran.txt")
  const scripts = { npm, npx: { posix: `echo "$@" > '${ran}'`, win32: `echo %*> "${ran}"` } }
  for (const [name, body] of Object.entries(scripts)) {
    if (process.platform === "win32") writeFileSync(join(dir, `${name}.cmd`), `@echo off\r\n${body.win32}\r\n`)
    else {
      writeFileSync(join(dir, name), `#!/bin/sh\n${body.posix}\n`)
      chmodSync(join(dir, name), 0o755)
    }
  }
  const inherited = Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH")
  const env = {
    ...Object.fromEntries(inherited),
    PATH: [dir, process.env["PATH"]].join(delimiter),
    LAZYCODEX_CURRENT_VERSION: "5.1.106",
    LAZYCODEX_LATEST_VERSION: "",
  }
  return { env, ran }
}

describe("runLazyCodexManualUpdate", () => {
  test("#given a newer release on npm #when updating #then the version is looked up and the installer runs (#17977)", async () => {
    const { env, ran } = fakeNpm({ posix: "echo 5.1.193", win32: "echo 5.1.193" })
    const lines: string[] = []

    const code = await runLazyCodexManualUpdate({ env, log: (line) => lines.push(line), invokedPath: "" })

    expect({ code, lines }).toEqual({ code: 0, lines: [] })
    expect(readFileSync(ran, "utf8").trim()).toBe("--yes lazycodex-ai@latest install --no-tui --codex-autonomous")
  })

  test("#given an npm that fails #when updating #then the reason is named and nothing is installed", async () => {
    const { env, ran } = fakeNpm({ posix: "exit 7", win32: "exit /b 7" })
    const lines: string[] = []

    const code = await runLazyCodexManualUpdate({ env, log: (line) => lines.push(line), invokedPath: "" })

    expect(code).toBe(1)
    expect(lines.join("\n")).toContain("exit code 7")
    expect(existsSync(ran)).toBe(false)
  })
})

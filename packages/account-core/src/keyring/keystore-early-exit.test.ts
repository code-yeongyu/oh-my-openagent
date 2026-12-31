import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, expect, test } from "bun:test"
import { createOsKeyStore } from "./keystore"

const PATH = process.env["PATH"]
const dirs: string[] = []
afterEach(() => {
  process.env["PATH"] = PATH
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Puts a program in the folder that fails at once and never reads its input. */
function toolThatEndsEarly(dir: string): void {
  if (process.platform === "win32") {
    copyFileSync(
      join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "hostname.exe"),
      join(dir, "secret-tool.exe"),
    )
    return
  }
  const tool = join(dir, "secret-tool")
  writeFileSync(tool, "#!/bin/sh\nexit 1\n")
  chmodSync(tool, 0o755)
}

test("#given a keyring tool that ends before it reads the secret #when a key is stored #then the store reports it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omo-keyring-tool-"))
  dirs.push(dir)
  toolThatEndsEarly(dir)
  process.env["PATH"] = `${dir}${delimiter}${PATH ?? ""}`

  const store = createOsKeyStore("early-exit", "linux", undefined, null)

  // More than a pipe holds, so that the end of the tool always meets a write that is still under way.
  await expect(store.write("x".repeat(4 * 1024 * 1024))).rejects.toThrow("Secret Service is unavailable")
})

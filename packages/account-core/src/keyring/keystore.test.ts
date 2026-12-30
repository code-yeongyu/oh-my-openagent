import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createOsKeyStore } from "./keystore"

describe("createOsKeyStore linux CLI backend", () => {
  // #18163: secret-tool ending before it reads the secret (no running keyring) must answer with the usual
  // unavailable message, not crash the process with an unhandled EPIPE on the child's stdin.
  test.skipIf(process.platform === "win32")(
    "#given secret-tool exits before reading stdin #when a secret larger than the pipe buffer is stored #then the write rejects as keyring unavailable",
    async () => {
      // given
      const bin = mkdtempSync(join(tmpdir(), "omo-secret-tool-"))
      const tool = join(bin, "secret-tool")
      writeFileSync(tool, "#!/bin/sh\nexit 1\n")
      chmodSync(tool, 0o755)
      const path = process.env["PATH"]
      process.env["PATH"] = `${bin}:${path ?? ""}`
      try {
        const store = createOsKeyStore("epipe", "linux", undefined, null)

        // when / then
        await expect(store.write("x".repeat(1024 * 1024))).rejects.toThrow(
          "omo account keys: the Linux Secret Service is unavailable.",
        )
      } finally {
        if (path === undefined) delete process.env["PATH"]
        else process.env["PATH"] = path
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )
})

import { describe, expect, test } from "bun:test"
import { copyFile, mkdtemp, readdir, rename } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)
const enabled = process.platform === "darwin" && process.env.OMO_REAL_MACOS_KEYCHAIN === "1"
const binary = process.env.OMO_TEST_OMO_BINARY
const replacement = process.env.OMO_TEST_OMO_BINARY_REPLACEMENT

describe.skipIf(!enabled || binary === undefined || replacement === undefined)(
  "real macOS keychain upgrade boundary (#17302/#17021)",
  () => {
    test("sign-in survives replacing the omo binary without a prompt", async () => {
      const first = await run(binary!, ["account", "show", "--json"], { timeout: 20_000 })
      expect(JSON.parse(first.stdout).signedIn).toBe(true)
      const staging = `${binary}.upgrade-${process.pid}`
      await copyFile(replacement!, staging)
      await rename(staging, binary!)
      const started = Date.now()
      const second = await run(binary!, ["account", "show", "--json"], {
        timeout: 20_000,
        env: { ...process.env, TMPDIR: undefined },
      })
      expect(Date.now() - started).toBeLessThan(20_000)
      expect(second.stderr).not.toMatch(/keychain|approval|prompt/i)
      expect(JSON.parse(second.stdout).signedIn).toBe(true)
    })

    test("unset or shared TMPDIR never receives the pinned helper", async () => {
      const scratch = await mkdtemp(join(tmpdir(), "omo-keychain-boundary-"))
      const before = await readdir(scratch)
      const result = await run(binary!, ["account", "show", "--json"], {
        timeout: 20_000,
        env: { ...process.env, TMPDIR: scratch },
      })
      expect(JSON.parse(result.stdout).signedIn).toBe(true)
      expect(await readdir(scratch)).toEqual(before)
    })
  },
)

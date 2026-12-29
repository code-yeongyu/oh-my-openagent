import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { astGrepRuntimeDir, provisionSgBinary, type SgProvisionOptions } from "@oh-my-opencode/utils"

import { createSgPathResolver } from "./sg-path"

const homes: string[] = []

function emptyMachine(env: Record<string, string> = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), "omo-sg-path-"))
  homes.push(homeDir)
  const resolver = {
    arch: "x64",
    env,
    // The developer's own ast-grep must not answer for the empty machine.
    fileExists: (path: string) => path.startsWith(homeDir) && existsSync(path),
    homeDir,
    platform: "linux" as const,
    runVersionProbeSync: () => "ast-grep 0.43.0",
    which: () => null,
  }
  return { homeDir, resolver, sgPath: join(astGrepRuntimeDir(join(homeDir, ".omo"), "linux", "x64"), "sg") }
}

/** Real file-system round trips, each of which lets a concurrent call take its next step. */
async function letOthersRun(dir: string): Promise<void> {
  for (let step = 0; step < 50; step += 1) await stat(dir)
}

async function failureOf(attempt: Promise<string>): Promise<{ message: string; hints: readonly string[] }> {
  const error = await attempt.then(
    (path) => {
      throw new Error(`resolved ${path}`)
    },
    (failure: unknown) => failure,
  )
  return error as { message: string; hints: readonly string[] }
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe("createSgPathResolver", () => {
  it("#given a server that is downloading #when another one gets its first call #then it waits and uses that download", async () => {
    const { homeDir, resolver, sgPath } = emptyMachine()
    let downloads = 0
    let other: Promise<string> | undefined
    const provision = async ({ targetDir }: SgProvisionOptions) => {
      downloads += 1
      other ??= createSgPathResolver({ provision, resolver })()
      await letOthersRun(homeDir)
      writeFileSync(join(targetDir, "sg"), "sg")
      return join(targetDir, "sg")
    }

    expect(await createSgPathResolver({ provision, resolver })()).toBe(sgPath)
    expect(await other).toBe(sgPath)
    expect(downloads).toBe(1)
  })

  it("#given a server that is downloading #when a waiting call is cancelled #then it stops waiting and a later call still works", async () => {
    const { homeDir, resolver, sgPath } = emptyMachine()
    const cancel = new AbortController()
    const waiting = createSgPathResolver({ provision: () => Promise.reject(new Error("must wait")), resolver })
    const provision = async ({ targetDir }: SgProvisionOptions) => {
      const cancelled = waiting(cancel.signal)
      await letOthersRun(homeDir)
      cancel.abort(new Error("parent process exited"))
      expect((await failureOf(cancelled)).message).toBe("parent process exited")
      writeFileSync(join(targetDir, "sg"), "sg")
      return join(targetDir, "sg")
    }

    await createSgPathResolver({ provision, resolver })()

    expect(await waiting()).toBe(sgPath)
  })

  it("#given a download that is cut off #when tools are called #then every call names the reason, nothing half-written is used and only the first one downloads", async () => {
    const { resolver, sgPath } = emptyMachine()
    let downloads = 0
    const fetchImpl = async () => {
      downloads += 1
      return new Response("half an archive")
    }
    const resolveSgPath = createSgPathResolver({
      provision: (options) => provisionSgBinary({ ...options, fetchImpl }),
      resolver,
    })

    const first = await failureOf(resolveSgPath())
    const second = await failureOf(resolveSgPath())

    expect(first.message).toContain("ast-grep binary not found")
    expect(first.hints[0]).toContain("checksum mismatch")
    expect(second.hints).toEqual(first.hints)
    expect(downloads).toBe(1)
    expect(existsSync(sgPath)).toBe(false)
  })

  it.each(["OMO_OFFLINE", "SENPI_OFFLINE", "PI_OFFLINE"])(
    "#given %s #when a tool is called #then nothing is downloaded",
    async (name) => {
      const { resolver } = emptyMachine({ [name]: "1" })
      let downloads = 0
      const provision = async () => {
        downloads += 1
        return ""
      }

      const failure = await failureOf(createSgPathResolver({ provision, resolver })())

      expect(failure.hints[0]).toContain("offline")
      expect(downloads).toBe(0)
    },
  )
})

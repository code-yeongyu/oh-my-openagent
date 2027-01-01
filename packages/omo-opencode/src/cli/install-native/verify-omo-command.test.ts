/// <reference types="bun-types" />

import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { createBinFixtureRoot } from "./omo-bin-test-fixtures"
import { verifyOmoCommand } from "./verify-omo-command"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function home(receipt?: string): { homeDir: string; binDir: string; binPath: string } {
  const homeDir = createBinFixtureRoot("verify-home")
  roots.push(homeDir)
  const binDir = join(homeDir, ".local", "bin")
  const binPath = join(binDir, "omo")
  mkdirSync(join(homeDir, ".omo"))
  writeFileSync(join(homeDir, ".omo", "install.json"), receipt ?? JSON.stringify({ schema: 1, binPath }))
  return { homeDir, binDir, binPath }
}

const environment = (...pathDirectories: string[]) => ({ pathDirectories, extraDirectories: [], isWindows: false })

describe("verifyOmoCommand", () => {
  test("#given the script's receipt #when its omo answers #then that omo is verified, whatever PATH has first", async () => {
    const { homeDir, binDir, binPath } = home()
    const asked: string[] = []
    const probeVersion = async (command: string) => {
      asked.push(command)
      return { exitCode: 0, stdout: "omo 5.1.203 (engine: senpi 1.2.3)\n" }
    }

    const onPath = await verifyOmoCommand({ environment: environment("/other", binDir), homeDir, probeVersion })
    const notYet = await verifyOmoCommand({ environment: environment("/other"), homeDir, probeVersion })

    expect(asked).toEqual([binPath, binPath])
    expect(onPath).toEqual({ ok: true, binPath, notes: [`${binPath} is omo 5.1.203 (engine: senpi 1.2.3)`] })
    expect(notYet.ok && notYet.notes.at(-1)).toBe("Open a new terminal to use omo there.")
  })

  test("#given an omo that fails or prints something else #then it is not verified and the warning names it", async () => {
    const { homeDir, binPath } = home()
    for (const [exitCode, stdout] of [
      [126, ""],
      [0, "another tool 1.0"],
    ] as const) {
      const result = await verifyOmoCommand({
        environment: environment(),
        homeDir,
        probeVersion: async () => ({ exitCode, stdout }),
      })
      expect(result.ok).toBe(false)
      expect(!result.ok && result.warnings[0]).toStartWith(`${binPath} --version did not answer`)
    }
  })

  test.each(["not json", "[]", '{"schema":2,"binPath":"/x/omo"}', '{"schema":1}'])(
    "#given the receipt %p #then nothing is started and the user is told to check",
    async (receipt) => {
      const { homeDir } = home(receipt)
      const result = await verifyOmoCommand({
        environment: environment(),
        homeDir,
        probeVersion: () => Promise.reject(new Error("started")),
      })
      expect(result).toEqual({
        ok: false,
        warnings: ["Could not find the omo that was installed. Open a new terminal and run omo --version to check."],
      })
    },
  )
})

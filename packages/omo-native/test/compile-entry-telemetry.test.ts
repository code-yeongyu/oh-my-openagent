import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isTelemetrySwitchedOffInUserConfig } from "../../omo-config-core/src/loader/telemetry-switch"
import { answerCompiledFastPath } from "../compile-entry"
import type { EmbeddedManifest } from "../compile-runtime"

// #15899: the compiled binary answers a static argv through answerCompiledFastPath and hands anything it declines to
// the service-auth program, which refused `omo telemetry` as an unknown command.
const manifest: EmbeddedManifest = { omoAiVersion: "9.9.9", enginePin: "2026.1.1", manifestSha: "m", entries: [] }
const originalHome = process.env.HOME
const originalExitCode = process.exitCode
const homes: string[] = []

function run(args: string[]): { handled: boolean; output: string[]; exitCode: typeof process.exitCode } {
  const home = mkdtempSync(join(tmpdir(), "omo-compiled-telemetry-"))
  homes.push(home)
  process.env.HOME = home
  const output: string[] = []
  const log = console.log
  const error = console.error
  console.log = (value?: unknown) => void output.push(String(value))
  console.error = (value?: unknown) => void output.push(String(value))
  process.exitCode = undefined
  try {
    return { handled: answerCompiledFastPath(args, manifest), output, exitCode: process.exitCode }
  } finally {
    console.log = log
    console.error = error
  }
}

afterEach(() => {
  process.env.HOME = originalHome
  process.exitCode = originalExitCode
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe("compiled dispatch of omo telemetry", () => {
  test("#given telemetry off #when the compiled fast path answers it #then the shared switch reads off", () => {
    const result = run(["telemetry", "off"])

    expect(result.handled).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(isTelemetrySwitchedOffInUserConfig({ HOME: process.env.HOME })).toBe(true)
  })

  test("#given telemetry status #when the compiled fast path answers it #then it reports the switch", () => {
    const result = run(["telemetry", "status"])

    expect(result.handled).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.output.join("\n")).toContain("telemetry switch: not off")
  })

  test("#given an unknown telemetry verb #when the compiled fast path answers it #then it is a usage error", () => {
    const result = run(["telemetry", "bogus"])

    expect(result.handled).toBe(true)
    expect(result.exitCode).toBe(2)
  })
})

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { isTelemetrySwitchedOffInUserConfig } from "../../omo-config-core/src/loader/telemetry-switch"
import { runTelemetryCommand } from "../bin/lib/telemetry-command.js"

const homes: string[] = []

function home(config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-telemetry-cmd-"))
  homes.push(dir)
  if (config !== undefined) {
    mkdirSync(join(dir, ".omo"), { recursive: true })
    writeFileSync(join(dir, ".omo", "omo.jsonc"), config)
    // writeFileSync's mode goes through the umask; chmod sets 0640 on every host (#16632).
    chmodSync(join(dir, ".omo", "omo.jsonc"), 0o640)
  }
  return dir
}

function run(args: string[], dir: string) {
  const out: string[] = []
  const error: string[] = []
  const code = runTelemetryCommand(args, {
    env: { HOME: dir },
    out: (line: string) => out.push(line),
    error: (line: string) => error.push(line),
  })
  return { code, out: out.join("\n"), error: error.join("\n") }
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// `omo telemetry off` writes the one switch every product reads (#15899): the shared reader must see what it wrote.
// Windows has no POSIX owner/group bits: Node reports a writable file as 0o666 there (as trust-ensure.test.ts expects).
const modeOf = (posix: number): number => (process.platform === "win32" ? 0o666 : posix)

describe("omo telemetry", () => {
  test("#given no omo config #when off runs #then the file is created and every product's reader sees the switch", () => {
    const dir = home()

    const result = run(["off"], dir)

    expect(result.code).toBe(0)
    expect(isTelemetrySwitchedOffInUserConfig({ HOME: dir })).toBe(true)
    expect(statSync(join(dir, ".omo", "omo.jsonc")).mode & 0o777).toBe(modeOf(0o600))
  })

  test("#given a commented config with telemetry on #when off runs #then only that value changes", () => {
    const text = `{\n  // keep me\n  "model_profile": "fast",\n  "telemetry": { "enabled": true, "rawTurnSampleRate": 0.5 }, /* tail */\n}\n`
    const dir = home(text)

    expect(run(["off"], dir).code).toBe(0)

    const written = readFileSync(join(dir, ".omo", "omo.jsonc"), "utf8")
    expect(written).toBe(text.replace('"enabled": true', '"enabled": false'))
    expect(statSync(join(dir, ".omo", "omo.jsonc")).mode & 0o777).toBe(modeOf(0o640))
    expect(isTelemetrySwitchedOffInUserConfig({ HOME: dir })).toBe(true)
  })

  test("#given a group-writable config and a umask that clears group write #when off runs #then the mode stays exactly as it was", () => {
    // given
    const dir = home(`{\n  "telemetry": { "enabled": true }\n}\n`)
    chmodSync(join(dir, ".omo", "omo.jsonc"), 0o664)
    const previous = process.umask(0o022)

    // when
    let result: ReturnType<typeof run>
    try {
      result = run(["off"], dir)
    } finally {
      process.umask(previous)
    }

    // then
    expect(result.code).toBe(0)
    expect(statSync(join(dir, ".omo", "omo.jsonc")).mode & 0o777).toBe(modeOf(0o664))
  })

  test("#given the switch off #when on runs #then the switch is cleared for every reader", () => {
    const dir = home('{ "telemetry": { "enabled": false } }')

    expect(run(["on"], dir).code).toBe(0)

    expect(isTelemetrySwitchedOffInUserConfig({ HOME: dir })).toBe(false)
  })

  test("#given a config that does not parse #when off runs #then it fails and leaves the file as it was", () => {
    const text = '{ "telemetry": '
    const dir = home(text)

    const result = run(["off"], dir)

    expect(result.code).toBe(1)
    expect(readFileSync(join(dir, ".omo", "omo.jsonc"), "utf8")).toBe(text)
  })

  test.each([[[]], [["maybe"]], [["off", "now"]]])("#given argv %p #when run #then it is a usage error", (args) => {
    const dir = home()

    expect(run(args, dir).code).toBe(2)
    expect(isTelemetrySwitchedOffInUserConfig({ HOME: dir })).toBe(false)
  })
})

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { isTelemetrySwitchedOffInUserConfig } from "./telemetry-switch"

const homes: string[] = []

function homeWith(files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), "omo-telemetry-switch-"))
  homes.push(home)
  mkdirSync(join(home, ".omo"), { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(home, ".omo", name), content)
  return home
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe("isTelemetrySwitchedOffInUserConfig", () => {
  test.each([
    ["root enabled false with comments", { "omo.jsonc": '// mine\n{ "telemetry": { "enabled": false, }, }\n' }, true],
    ["omo.json fallback", { "omo.json": '{ "telemetry": { "enabled": false } }' }, true],
    ["omo.jsonc wins over omo.json", { "omo.jsonc": "{}", "omo.json": '{ "telemetry": { "enabled": false } }' }, false],
    ["root enabled true", { "omo.jsonc": '{ "telemetry": { "enabled": true } }' }, false],
    ["no telemetry key", { "omo.jsonc": "{}" }, false],
    [
      "profile key only",
      { "omo.jsonc": '{ "profiles": { "omo-desktop": { "telemetry": { "enabled": false } } } }' },
      false,
    ],
    ["opencode block only", { "omo.jsonc": '{ "[opencode]": { "telemetry": false } }' }, false],
    ["parse error", { "omo.jsonc": '{ "telemetry": { "enabled": false ' }, false],
    ["no file", {}, false],
  ])("#given %s #when the switch is read #then switched off is %p", (_name, files, expected) => {
    const home = homeWith(files)

    expect(isTelemetrySwitchedOffInUserConfig({ HOME: home })).toBe(expected)
  })

  test("#given a profile that re-enables telemetry #when the root switch is off #then it stays off", () => {
    const home = homeWith({
      "omo.jsonc":
        '{ "telemetry": { "enabled": false }, "profiles": { "omo-desktop": { "telemetry": { "enabled": true } } } }',
    })

    expect(isTelemetrySwitchedOffInUserConfig({ HOME: home, OMO_PROFILE: "omo-desktop" })).toBe(true)
  })
})

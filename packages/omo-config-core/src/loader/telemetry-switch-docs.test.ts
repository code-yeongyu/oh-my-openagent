import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"

import { isTelemetrySwitchedOffInUserConfig } from "./telemetry-switch"

// #15899: the policy and the guide each show the one switch as a `~/.omo/omo.jsonc` snippet. That snippet is a
// machine-consumed value: written to a user's file, the shared reader every product calls must read it as off.
const repoRoot = join(import.meta.dir, "..", "..", "..", "..")
const DOCS = [
  ["docs/legal/privacy-policy.md", "**One switch turns telemetry off in every product.**"],
  ["docs/guide/telemetry.md", "## Turn it off"],
] as const

function firstJsoncBlockAfter(doc: string, anchor: string): string {
  const body = readFileSync(join(repoRoot, doc), "utf8")
  const start = body.indexOf(anchor)
  if (start === -1) throw new Error(`${doc}: section ${anchor} not found`)
  const block = /```jsonc\n([\s\S]*?)```/.exec(body.slice(start))
  if (block?.[1] === undefined) throw new Error(`${doc}: no jsonc block after ${anchor}`)
  return block[1]
}

describe("the documented telemetry switch", () => {
  for (const [doc, anchor] of DOCS) {
    test(`#given the switch snippet in ${doc} #when it is a user's omo.jsonc #then every product reads telemetry as off`, () => {
      const home = mkdtempSync(join(tmpdir(), "omo-switch-docs-"))
      try {
        mkdirSync(join(home, ".omo"))
        writeFileSync(join(home, ".omo", "omo.jsonc"), firstJsoncBlockAfter(doc, anchor))

        expect(isTelemetrySwitchedOffInUserConfig({ HOME: home })).toBe(true)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
  }
})

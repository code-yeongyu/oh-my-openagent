import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// #15955: the receipt book and its record (receipts.ts, receipt-record.ts, receipt-refusals.ts) run only inside a keyed
// thread call, so they ship once, in the thread client sidecar that call loads, and no other bundle that holds a thread
// control carries them.
const repoRoot = fileURLToPath(new URL("../../../../../../", import.meta.url))
const plugin = join(repoRoot, "packages", "omo-senpi", "plugin")
const SIDECAR = join(plugin, "extensions", "omo-thread-client.js")
const OMO = join(plugin, "extensions", "omo.js")
const SDK_FILES = [
  join(plugin, "runtime", "thread-sdk", "sdk.js"),
  join(plugin, "runtime", "omo-sdk", "threads.js"),
  join(repoRoot, "packages", "omo-native", "bin", "lib", "remote-sdk.generated.js"),
]

// Text a minifier writes byte for byte: the book's and its refusals' own sentences, and the tail of the record's thread
// link pattern (thread-link.ts writes the link's prefix too, never this whole pattern).
const PROBES = [
  "this call no longer held its receipt",
  "The gateway store is locked by another process; nothing ran.",
  "The gateway store could not record the call; nothing ran.",
  String.raw`(omo-thread:\/\/v1\/[^)]+)\)$/s`,
]

function bundle(path: string): string {
  expect(existsSync(path), `missing built bundle at ${path}`).toBe(true)
  return readFileSync(path, "utf8")
}

describe("the receipt book and record ship only in the thread client sidecar", () => {
  it("#given the built sidecar #when each probe is looked up #then every probe is there", () => {
    const sidecar = bundle(SIDECAR)
    expect(PROBES.filter((probe) => !sidecar.includes(probe))).toEqual([])
  })

  for (const path of [OMO, ...SDK_FILES])
    it(`#given ${path.slice(repoRoot.length)} #when each probe is looked up #then none is there`, () => {
      const text = bundle(path)
      expect(PROBES.filter((probe) => text.includes(probe))).toEqual([])
    })
})

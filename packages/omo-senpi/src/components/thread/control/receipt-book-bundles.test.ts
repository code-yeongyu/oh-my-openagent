import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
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

// #14997 rides the same car (LEAD ruling, train 23): a model switch's settle, outcome classification and effect id
// (control/set-model.ts, set-model-outcome.ts) run only inside a thread_set_model call, so they ship in the sidecar too.
// The SDK root splits shared code into hashed chunks, so every file of runtime/omo-sdk is read.
const SDK_ROOT_DIR = join(plugin, "runtime", "omo-sdk")
const SWITCH_PROBES = [
  // The effect-ledger key a keyed switch carries.
  "set_model:${",
  // The uncertain answer when the holder's state cannot be read back after the switch.
  "could not be read back, so whether it took effect is unknown",
  // The not_applied classification.
  "its state changed in a way this call did not ask for",
]

describe("the model switch outcome and effect id ship only in the thread client sidecar", () => {
  it("#given the built sidecar #when each probe is looked up #then every probe is there", () => {
    const sidecar = bundle(SIDECAR)
    expect(SWITCH_PROBES.filter((probe) => !sidecar.includes(probe))).toEqual([])
  })

  it("#given omo.js, the thread SDK, remote-sdk and every SDK root file #when each probe is looked up #then none is there", () => {
    const sdkRoot = readdirSync(SDK_ROOT_DIR)
      .filter((name) => name.endsWith(".js"))
      .map((name) => join(SDK_ROOT_DIR, name))
    const carrying = [OMO, ...SDK_FILES, ...sdkRoot].flatMap((path) => {
      const text = bundle(path)
      return SWITCH_PROBES.filter((probe) => text.includes(probe)).map(
        (probe) => `${path.slice(repoRoot.length)}: ${probe}`,
      )
    })
    expect(carrying).toEqual([])
  })
})

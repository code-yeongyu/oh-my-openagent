import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { ADDRESS_TEXTS } from "./address/refusal-texts"
import { CONTROL_TEXTS } from "./control/refusal-texts"
import { RELAY_TEXTS } from "./remote/refusal-texts"

// #15812: the refusal and guidance sentences ship once, in the thread client sidecar that renders them. Every other bundle
// that holds a thread control carries the template ids and loads the sentences from that sidecar before a call.
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url))
const plugin = join(repoRoot, "packages", "omo-senpi", "plugin")
const SIDECAR = join(plugin, "extensions", "omo-thread-client.js")
const WITHOUT_TEXTS = [
  join(plugin, "extensions", "omo.js"),
  join(plugin, "runtime", "thread-sdk", "sdk.js"),
  join(plugin, "runtime", "omo-sdk", "threads.js"),
  join(repoRoot, "packages", "omo-native", "bin", "lib", "remote-sdk.generated.js"),
]

// One probe per template: the longest run of its raw template that a minifier writes byte for byte (no quote, escape or
// non-ASCII character) and that holds a `{slot}` marker. Only the template table spells a sentence with that marker (code
// that writes a similar sentence by hand interpolates it), so finding a probe in a bundle means the table was bundled.
function probeOf(template: string): string {
  const runs = template.split(/["'`\\$]|[^\x20-\x7e]/).filter((run) => /\{[a-z_]+\}/.test(run))
  return runs.reduce((longest, run) => (run.trim().length > longest.length ? run.trim() : longest), "")
}

const probes = Object.entries({ ...CONTROL_TEXTS, ...ADDRESS_TEXTS, ...RELAY_TEXTS }).flatMap(([id, text]) => {
  // Guidance templates (a field an ok answer carries) join this table with #14951's receipt record; each has a message today.
  const probe = probeOf(text.message)
  return probe.length >= 24 ? [{ id, probe }] : []
})

function bundle(path: string): string {
  expect(existsSync(path), `missing built bundle at ${path}`).toBe(true)
  return readFileSync(path, "utf8")
}

describe("the refusal and guidance texts ship only in the thread client sidecar", () => {
  it("#given the built sidecar #when each template's probe is looked up #then every probe is there", () => {
    const sidecar = bundle(SIDECAR)
    // dev's tables give 47 probes; #14951's control templates (B1a) add more.
    expect(probes.length).toBeGreaterThan(40)
    expect(probes.filter(({ probe }) => !sidecar.includes(probe)).map(({ id }) => id)).toEqual([])
  })

  for (const path of WITHOUT_TEXTS)
    it(`#given ${path.slice(repoRoot.length)} #when each template's probe is looked up #then none is there`, () => {
      const text = bundle(path)
      expect(probes.filter(({ probe }) => text.includes(probe)).map(({ id }) => id)).toEqual([])
    })
})

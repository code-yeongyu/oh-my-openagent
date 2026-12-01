import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// #14951: a thread_read's slice (the transcript reader, the entry pages, item ids and `after`) runs only inside a
// thread_read or threads.read call, so it ships once, in the thread client sidecar that call loads, and no other bundle
// that holds the read tool carries it.
const repoRoot = fileURLToPath(new URL("../../../../../../", import.meta.url))
const plugin = join(repoRoot, "packages", "omo-senpi", "plugin")
const SIDECAR = join(plugin, "extensions", "omo-thread-client.js")
const SDK_ROOT_DIR = join(plugin, "runtime", "omo-sdk")
const BUNDLES = [
  join(plugin, "extensions", "omo.js"),
  join(plugin, "runtime", "thread-sdk", "sdk.js"),
  join(repoRoot, "packages", "omo-native", "bin", "lib", "remote-sdk.generated.js"),
]

// Text a minifier writes byte for byte: the `after` refusals' template ids and the reader's item-id field.
const PROBES = [
  "control.read_after_not_found",
  "control.read_after_with_cursor",
  "control.read_after_unsupported",
  "item_ids",
]

function bundle(path: string): string {
  expect(existsSync(path), `missing built bundle at ${path}`).toBe(true)
  return readFileSync(path, "utf8")
}

describe("thread_read's slice ships only in the thread client sidecar", () => {
  it("#given the built sidecar #when each probe is looked up #then every probe is there", () => {
    const sidecar = bundle(SIDECAR)
    expect(PROBES.filter((probe) => !sidecar.includes(probe))).toEqual([])
  })

  it("#given omo.js, the thread SDK, remote-sdk and every SDK root file #when each probe is looked up #then none is there", () => {
    const sdkRoot = readdirSync(SDK_ROOT_DIR)
      .filter((name) => name.endsWith(".js"))
      .map((name) => join(SDK_ROOT_DIR, name))
    const carrying = [...BUNDLES, ...sdkRoot].flatMap((path) => {
      const text = bundle(path)
      return PROBES.filter((probe) => text.includes(probe)).map((probe) => `${path.slice(repoRoot.length)}: ${probe}`)
    })
    expect(carrying).toEqual([])
  })
})

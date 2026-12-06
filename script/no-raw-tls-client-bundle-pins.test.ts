import { describe, expect, test } from "bun:test"
import type { AllowlistEntry, ScanItem } from "./no-raw-tls-client"
import { evaluateShippedSource } from "./no-raw-tls-client-scan"

const SOURCE = "packages/utils/src/runtime/spawn.ts"
const BUNDLE = "packages/omo-senpi/plugin/extensions/omo.js"
const sourceText = "const runtime = globalThis\nfunction getBunRuntime() {\n  return runtime.Bun\n}\n"
const bundleText = (name: string) => "var " + name + "=globalThis;function _h(){return " + name + ".Bun}\n"
const pin = (bundles: readonly string[], count = 1): AllowlistEntry => ({
  file: SOURCE,
  call: "runtime.Bun",
  count,
  reason: "fixture",
  bundles,
})
const verdict = (items: readonly ScanItem[], entries: readonly AllowlistEntry[]) =>
  evaluateShippedSource([...items], [...entries])

describe("allowlist entries pinned to a source call site and the bundles that inline it", () => {
  test("#given a source pin listing a bundle #when the bundle is regenerated under another minified name #then both still pass", () => {
    for (const name of ["bh", "t", "Qz"]) {
      const items = [
        { path: SOURCE, content: sourceText },
        { path: BUNDLE, content: bundleText(name) },
      ]
      expect(verdict(items, [pin([BUNDLE])]), name).toEqual({ offenders: [], stale: [] })
    }
  })

  test("#given a client added in source without an entry #then it fails the source pin's count", () => {
    const items = [
      { path: SOURCE, content: sourceText + "export const other = () => runtime.Bun\n" },
      { path: BUNDLE, content: bundleText("bh") },
    ]
    expect(verdict(items, [pin([BUNDLE])]).stale).toContain(SOURCE + ": expected runtime.Bun x1, found x2")
  })

  test("#given a bundle with more hits of the pinned kind than its source entries #then the extra is an offender", () => {
    const items = [
      { path: SOURCE, content: sourceText },
      { path: BUNDLE, content: bundleText("bh") + "function x(){return [Bun]}\n" },
    ]
    expect(verdict(items, [pin([BUNDLE])]).offenders.filter((o) => o.startsWith(BUNDLE + ":"))).toEqual([
      BUNDLE + ":2  Bun",
    ])
  })

  test("#given a bundle hit of a kind no source entry declares #then it is an offender", () => {
    const items = [
      { path: SOURCE, content: sourceText },
      { path: BUNDLE, content: bundleText("bh") + 'import tls from "node:tls"\n' },
    ]
    expect(verdict(items, [pin([BUNDLE])]).offenders.filter((o) => o.startsWith(BUNDLE + ":"))).toEqual([
      BUNDLE + ':2  import tls from "node:tls"',
    ])
  })

  test("#given a source pin whose source call is gone #then the entry is stale", () => {
    const items = [
      { path: SOURCE, content: "export const nothing = 1\n" },
      { path: BUNDLE, content: bundleText("bh") },
    ]
    expect(verdict(items, [pin([BUNDLE])]).stale).toContain(SOURCE + ": expected runtime.Bun x1, found x0")
  })

  test("#given a source pin listing a bundle that no longer inlines it #then the entry is stale", () => {
    const items = [
      { path: SOURCE, content: sourceText },
      { path: BUNDLE, content: "export const unrelated = 1\n" },
    ]
    expect(verdict(items, [pin([BUNDLE])]).stale).toContain(
      BUNDLE + ": expected runtime global as a value: Bun x1 from " + SOURCE + ", found x0",
    )
  })

  test("#given a source pin listing a bundle that is not scanned #then the entry is stale", () => {
    expect(verdict([{ path: SOURCE, content: sourceText }], [pin([BUNDLE])]).stale).toContain(
      BUNDLE + ": listed by the entry for " + SOURCE + " but no longer scanned",
    )
  })

  test("#given the pinned hit swapped for another kind at the same count #then it is an offender and the pin is stale", () => {
    const items = [
      { path: SOURCE, content: sourceText },
      { path: BUNDLE, content: "export const r = (x) => x(Bun.connect)\n" },
    ]
    const result = verdict(items, [pin([BUNDLE])])
    expect(result.offenders).toEqual([BUNDLE + ":1  Bun.connect"])
    expect(result.stale).toContain(
      BUNDLE + ": expected runtime global as a value: Bun x1 from " + SOURCE + ", found x0",
    )
  })

  test("#given the pinned kind swapped for a kind sharing its prefix #then it is an offender and the pin is stale", () => {
    const items = [
      { path: SOURCE, content: sourceText },
      { path: BUNDLE, content: 'export const d = Object.getOwnPropertyDescriptor(globalThis, "Bun")\n' },
    ]
    const result = verdict(items, [pin([BUNDLE])])
    expect(result.offenders).toHaveLength(1)
    expect(result.stale).toContain(
      BUNDLE + ": expected runtime global as a value: Bun x1 from " + SOURCE + ", found x0",
    )
  })

  test("#given two bundles with the same file name, one listed #then the other's hit is an offender", () => {
    const twin = "packages/omo-codex/plugin/extensions/omo.js"
    const items = [
      { path: SOURCE, content: sourceText },
      { path: BUNDLE, content: bundleText("bh") },
      { path: twin, content: bundleText("t") },
    ]
    expect(verdict(items, [pin([BUNDLE])]).offenders).toEqual([twin + ":1  t.Bun"])
  })

  test("#given a bundle that ships the pinned source but is not in the entry's list #then its hit is an offender", () => {
    const unlisted = "packages/omo-codex/scripts/install-dist/install-local.mjs"
    const items = [
      { path: SOURCE, content: sourceText },
      { path: BUNDLE, content: bundleText("bh") },
      { path: unlisted, content: bundleText("runtime") },
    ]
    expect(verdict(items, [pin([BUNDLE])]).offenders).toEqual([unlisted + ":1  runtime.Bun"])
  })

  test("#given two source pins inlined into one bundle #then the bundle needs exactly their sum", () => {
    const other = "packages/omo-native/remote-bootstrap.ts"
    const otherEntry: AllowlistEntry = { file: other, call: "Bun", count: 1, reason: "fixture", bundles: [BUNDLE] }
    const items = [
      { path: SOURCE, content: sourceText },
      { path: other, content: "export const list = () => [Bun]\n" },
    ]
    const withBundle = (content: string) => verdict([...items, { path: BUNDLE, content }], [pin([BUNDLE]), otherEntry])
    expect(withBundle(bundleText("bh") + "function y(){return [Bun]}\n")).toEqual({ offenders: [], stale: [] })
    expect(withBundle(bundleText("bh")).stale).toContain(
      BUNDLE + ": expected runtime global as a value: Bun x2 from " + SOURCE + ", " + other + ", found x1",
    )
  })
})

import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ALLOWLIST } from "./no-raw-tls-client-allowlist"
import { checkShippedTree } from "./no-raw-tls-client-check"
import { discoverPluginBuiltRuntimes, evaluateBuiltRuntimeProbe, KNOWN_BUILT_RUNTIMES } from "./no-raw-tls-client-scan"

describe("built omowright runtime probe (CI)", () => {
  test("#given CI and a missing KNOWN_BUILT_RUNTIMES file #when probed #then the failure names the expected path", () => {
    const verdict = evaluateBuiltRuntimeProbe({
      known: KNOWN_BUILT_RUNTIMES,
      treeExists: () => true,
      present: () => false,
      discovered: [],
      ci: "true",
    })
    expect(
      verdict.failures.some((line) =>
        line.includes("packages/omo-codex/plugin/skills/browser/runtime/omowright/index.js"),
      ),
      JSON.stringify(verdict),
    ).toBe(true)
    expect(verdict.scanned).toEqual([])
  })

  test("#given CI and a staged runtime file missing from KNOWN_BUILT_RUNTIMES #when probed #then the failure names the file", () => {
    const staged = "packages/omo-codex/plugin/skills/browser/runtime/omowright/worker.js"
    const verdict = evaluateBuiltRuntimeProbe({
      known: KNOWN_BUILT_RUNTIMES,
      treeExists: () => true,
      present: () => true,
      discovered: [...KNOWN_BUILT_RUNTIMES, staged],
      ci: "true",
    })
    expect(
      verdict.failures.some((line) => line.includes(staged) && line.includes("KNOWN_BUILT_RUNTIMES")),
      JSON.stringify(verdict),
    ).toBe(true)
  })

  test("#given CI and the omo-native runtime unbuilt #when probed #then only a built omo-native tree must hold it (#12242)", () => {
    const native = KNOWN_BUILT_RUNTIMES.filter((file) => file.startsWith("packages/omo-native/plugin/"))
    const nativeMissing = (treeExists: boolean) =>
      evaluateBuiltRuntimeProbe({
        known: KNOWN_BUILT_RUNTIMES,
        treeExists: () => treeExists,
        present: (file) => !native.includes(file),
        discovered: [],
        ci: "true",
      }).failures
    expect(native.length).toBeGreaterThan(0)
    expect(nativeMissing(false)).toEqual([])
    expect(nativeMissing(true).filter((line) => native.some((file) => line.includes(file)))).toHaveLength(native.length)
  })

  test("#given no CI #when a runtime is absent or unlisted #then the probe scans what exists without failing", () => {
    const verdict = evaluateBuiltRuntimeProbe({
      known: KNOWN_BUILT_RUNTIMES,
      treeExists: () => true,
      present: (file) => file === KNOWN_BUILT_RUNTIMES[0],
      discovered: [KNOWN_BUILT_RUNTIMES[0], "packages/omo-codex/plugin/skills/browser/runtime/omowright/worker.js"],
      ci: undefined,
    })
    expect(verdict).toEqual({ scanned: [KNOWN_BUILT_RUNTIMES[0]], failures: [] })
  })

  // Security contract (#12242): the omo-native runtime's allowlist entries must not mask a new raw TLS call. The
  // payload job scans the built tree with check:tls-client, which reads exactly the runtimes the probe scanned.
  test("#given a built omo-native runtime #when a raw TLS call is injected #then the content guard reports it", () => {
    const native = "packages/omo-native/plugin/skills/browser/runtime/omowright/index.js"
    const { scanned } = evaluateBuiltRuntimeProbe({
      known: KNOWN_BUILT_RUNTIMES,
      treeExists: () => true,
      present: () => true,
      discovered: [...KNOWN_BUILT_RUNTIMES],
      ci: "true",
    })
    expect(scanned).toContain(native)
    const allowed =
      'const https = __require("https")\nconst tls = __require("tls")\nexport const s = tls.connect(options)\n'
    const corpus = mkdtempSync(path.join(tmpdir(), "omo-tls-native-"))
    try {
      const offendersWith = (content: string) => {
        mkdirSync(path.dirname(path.join(corpus, native)), { recursive: true })
        writeFileSync(path.join(corpus, native), content)
        return checkShippedTree(corpus, scanned, ALLOWLIST).offenders.filter((line) => line.startsWith(`${native}:`))
      }
      expect(offendersWith(allowed)).toEqual([])
      expect(offendersWith(`${allowed}export const t = tls.connect({ host: hostname, port: 443 })\n`)).toHaveLength(1)
    } finally {
      rmSync(corpus, { recursive: true, force: true })
    }
  })

  test("#given the built tree #when runtime directories are discovered #then every staged omowright file is a KNOWN_BUILT_RUNTIMES entry", () => {
    const unlisted = discoverPluginBuiltRuntimes().filter((file) => !KNOWN_BUILT_RUNTIMES.includes(file))
    expect(unlisted, "built omowright runtimes missing from KNOWN_BUILT_RUNTIMES").toEqual([])
  })
})

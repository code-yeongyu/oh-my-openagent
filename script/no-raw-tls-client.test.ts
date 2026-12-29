import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ALLOWLIST } from "./no-raw-tls-client-allowlist"
import { checkShippedTree } from "./no-raw-tls-client-check"
import {
  type AllowlistEntry,
  type ScanItem,
  collectShippedSourceFiles,
  evaluateShippedSource,
  findRawTlsClients,
  isKnownBuiltRuntime,
  isScannedSourceFile,
  listTrackedFiles,
  readSourceFile,
  WORKSPACE_ROOT,
} from "./no-raw-tls-client-scan"

describe("no raw TLS client calls in shipped source (CVE-2026-48618, Bun 1.4.2)", () => {
  test("#given raw client samples #when scanned #then sampled client patterns, module forms and bindings are caught with line numbers", () => {
    const samples: Array<[string, string]> = [
      ['module access: import from "node:tls"', 'import { connect } from "node:tls";'],
      ['module access: import from "node:https"', 'import { createServer } from "node:https";'],
      ['module access: import from "node:http2"', 'import { createServer } from "node:http2"; createServer(h);'],
      ["tls.connect(", "await tls.connect({ host: hostname, port: 443 });"],
      ["https.request(", "https.request(url, onResponse);"],
      ["https.get(", "https.get(url, onResponse);"],
      ["http2.connect(", 'http2.connect("https://example.com");'],
      ["Bun.connect(", "Bun.connect({ hostname: host, port: 1 });"],
      ["new https.Agent(", "new https.Agent({ keepAlive: true });"],
      ["new tls.TLSSocket(", "new tls.TLSSocket(socket, options);"],
      ["checkServerIdentity", "const options = { checkServerIdentity: () => undefined };"],
      ['require("node:tls")', 'const tls = require("node:tls");'],
      ['require("https")', "const https = require('https');"],
      ['import("node:tls")', 'const tls = await import("node:tls");'],
      ['getBuiltinModule("node:tls")', 'const tls = process.getBuiltinModule("node:tls");'],
      ['getBuiltinModule("node:http2")', 'const h2 = process.getBuiltinModule("node:http2");'],
      ['re-export from "node:tls"', 'export { connect } from "node:tls";'],
      ['re-export from "node:https"', 'export * from "node:https";'],
      ['module access: import from "node:http2"', 'import * as http2 from "node:http2";'],
      ['module access: import from "node:https"', 'import https from "node:https";'],
      [
        'binding call: httpsGet (imported from "node:https")',
        'import { get as httpsGet } from "node:https";\nhttpsGet(url);',
      ],
      ['binding call: connect (imported from "node:http2")', 'import { connect } from "node:http2";\nconnect(host);'],
      ['binding call: h2c (imported from "node:http2")', 'import { connect as h2c } from "node:http2";\nh2c(host);'],
      [
        'binding call: TLSSocket (imported from "node:tls")',
        'import { TLSSocket } from "node:tls";\nnew TLSSocket(sock);',
      ],
      ['template import of "node:tls"', "const tls = await import(`node:tls`);"],
      ['template require of "node:https"', "const m = require(`node:https`);"],
    ]
    for (const [id, sample] of samples) {
      const hits = findRawTlsClients(sample)
      expect(
        hits.some((hit) => hit.id === id),
        "sample not caught as " + id + ": " + sample,
      ).toBe(true)
    }
    const positioned = findRawTlsClients('const a = 1;\n\nawait tls.connect({ host: "x", port: 1 });')
    expect(positioned).toEqual([{ line: 3, id: "tls.connect(", text: 'tls.connect({host: "x", port: 1})' }])
  })

  test("#given inert neighbors #when scanned #then nothing is flagged", () => {
    const samples = [
      'import { connect } from "node:tlsx"; connect(h);',
      'import type { Agent } from "node:https";',
      "const response = await fetch(url);",
      "const { hostname } = new URL(url);",
      "tls.createServer(options, handler);",
      "https.createServer(options, handler);",
      "Bun.serve({ fetch: handler });",
      'const note = "prefer tls.connect over rolling your own";',
    ]
    for (const sample of samples) {
      expect(findRawTlsClients(sample), "unexpected hit: " + sample).toEqual([])
    }
  })

  test("#given candidate paths #when classified #then only shipped source files are scanned", () => {
    expect(isScannedSourceFile("packages/omo-opencode/src/shared/client.ts")).toBe(true)
    expect(isScannedSourceFile("packages/omo-codex/plugin/components/bootstrap/src/cli.ts")).toBe(true)
    expect(isScannedSourceFile("packages/omo-codex/plugin/scripts/tool.mjs")).toBe(true)
    expect(isScannedSourceFile("bin/platform.js")).toBe(true)
    expect(isScannedSourceFile("packages/memory-core/src/fs/client.test.ts")).toBe(false)
    expect(isScannedSourceFile("packages/memory-core/src/README.md")).toBe(false)
    expect(isScannedSourceFile("packages/omo-codex/plugin/components/bootstrap/test/download.test.ts")).toBe(false)
    expect(isScannedSourceFile("packages/memory-core/src/types.d.ts")).toBe(false)
  })

  test("#given the scan #when collected #then only tracked sources and known shipped builds are scanned", () => {
    const tracked = new Set(listTrackedFiles())
    const files = collectShippedSourceFiles()
    for (const file of files) {
      expect(tracked.has(file) || isKnownBuiltRuntime(file), "untracked file scanned: " + file).toBe(true)
    }
    const collected = new Set(files)
    for (const shipped of [
      "bin/platform.js",
      "postinstall.mjs",
      "packages/shared-skills/index.mjs",
      "packages/omo-native/compile-entry.ts",
      "packages/omo-codex/scripts/check-model-catalog-parity.mjs",
    ]) {
      expect(collected.has(shipped), "shipped file not scanned: " + shipped).toBe(true)
    }
    const bundle = "packages/omo-senpi/plugin/extensions/omo.js"
    if (process.env.CI !== undefined || readSourceFile(path.join(WORKSPACE_ROOT, bundle)) !== null) {
      expect(collected.has(bundle), "built Senpi extension not scanned: " + bundle).toBe(true)
    }
  })

  test("#given source reads #when a file is missing or a path is a directory #then only ENOENT is tolerated", () => {
    expect(readSourceFile(path.join(WORKSPACE_ROOT, "definitely-missing-file.ts"))).toBe(null)
    expect(() => readSourceFile(path.join(WORKSPACE_ROOT, "bin"))).toThrow()
  })

  test("#given calls with tricky strings #when normalized #then string contents stay distinct", () => {
    const paren = findRawTlsClients('tls.connect({ host: ")" + h });')
    expect(paren[0]?.text).toBe('tls.connect({host: ")" + h})')
    const withSpaces = findRawTlsClients('tls.connect({ host: "a  b" });')
    const single = findRawTlsClients('tls.connect({ host: "a b" });')
    expect(withSpaces[0]?.text).not.toBe(single[0]?.text)
    const long1 = 'tls.connect({ pad: "' + "x".repeat(500) + '" });'
    const long2 = 'tls.connect({ pad: "' + "x".repeat(499) + 'y" });'
    const t1 = findRawTlsClients(long1)[0]?.text
    const t2 = findRawTlsClients(long2)[0]?.text
    expect(t1 !== undefined && t2 !== undefined && t1 !== t2, ">400-char calls must not collide").toBe(true)
  })

  describe("allowlist pins exact call sites (in-memory)", () => {
    const pinnedCallEntry = (): AllowlistEntry => ({
      file: "pkg/a.ts",
      call: "http2.connect(baseUrl)",
      count: 2,
      reason: "host comes from new URL(...).hostname",
    })

    test("#given the exact allowlisted calls #when evaluated #then they pass with the exact counts", () => {
      const entries: AllowlistEntry[] = [
        pinnedCallEntry(),
        { file: "pkg/b.mjs", call: 'require("node:https")', count: 1, reason: "host is a literal" },
        { file: "pkg/b.mjs", call: "https.get(url)", count: 1, reason: "host is a literal" },
      ]
      const scan: ScanItem[] = [
        { path: "pkg/a.ts", content: "one();\nhttp2.connect(baseUrl);\ntwo();\nhttp2.connect(baseUrl);\n" },
        { path: "pkg/b.mjs", content: 'const https = require("node:https");\nhttps.get(url);\n' },
      ]
      expect(evaluateShippedSource(scan, entries)).toEqual({ offenders: [], stale: [] })
    })

    test("#given an allowlisted file with an extra different raw call #when evaluated #then it fails", () => {
      const scan: ScanItem[] = [
        {
          path: "pkg/a.ts",
          content: 'http2.connect(baseUrl);\nhttp2.connect(baseUrl);\ntls.connect({ host: "x", port: 1 });\n',
        },
      ]
      const verdict = evaluateShippedSource(scan, [pinnedCallEntry()])
      expect(
        verdict.offenders.some((line) => line.includes('tls.connect({host: "x", port: 1})')),
        "expected the new tls.connect to be flagged: " + JSON.stringify(verdict),
      ).toBe(true)
    })

    test("#given an extra occurrence of the allowlisted call #when evaluated #then the count mismatch fails", () => {
      const scan: ScanItem[] = [
        { path: "pkg/a.ts", content: "http2.connect(baseUrl);\nhttp2.connect(baseUrl);\nhttp2.connect(baseUrl);\n" },
      ]
      const verdict = evaluateShippedSource(scan, [pinnedCallEntry()])
      expect(
        verdict.stale.some((line) => line.includes("expected http2.connect(baseUrl) x2, found x3")),
        "expected a count mismatch: " + JSON.stringify(verdict),
      ).toBe(true)
    })

    test("#given a stale entry whose call is gone #when evaluated #then it fails", () => {
      const scan: ScanItem[] = [{ path: "pkg/a.ts", content: 'tls.connect({ host: "y", port: 2 });\n' }]
      const verdict = evaluateShippedSource(scan, [pinnedCallEntry()])
      expect(
        verdict.stale.some((line) => line.includes("expected http2.connect(baseUrl) x2, found x0")),
        "expected the stale entry to fail: " + JSON.stringify(verdict),
      ).toBe(true)
    })

    test("#given a named import and call pinned separately #when evaluated #then new calls still fail", () => {
      const entries: AllowlistEntry[] = [
        {
          file: "pkg/b.mjs",
          call: 'import { get as httpsGet } from "node:https"',
          count: 1,
          reason: "supplies the pinned URL client",
        },
        { file: "pkg/b.mjs", call: 'httpsGet(url, { redaction: "none" })', count: 1, reason: "host is a literal" },
      ]
      const exact: ScanItem[] = [
        {
          path: "pkg/b.mjs",
          content: 'import { get as httpsGet } from "node:https";\nhttpsGet(url, { redaction: "none" });\n',
        },
      ]
      expect(evaluateShippedSource(exact, entries)).toEqual({ offenders: [], stale: [] })
      const extra: ScanItem[] = [
        {
          path: "pkg/b.mjs",
          content:
            'import { get as httpsGet } from "node:https";\nhttpsGet(url, { redaction: "none" });\nhttpsGet({ host, servername: host });\n',
        },
      ]
      expect(evaluateShippedSource(extra, entries).offenders.length > 0, "new binding call must fail").toBe(true)
      const importPinned: AllowlistEntry[] = [
        { file: "pkg/b.mjs", call: 'import { get as httpsGet } from "node:https"', count: 1, reason: "x" },
      ]
      expect(
        evaluateShippedSource(exact, importPinned).offenders.length > 0,
        "pinning an acquisition does not exempt its calls",
      ).toBe(true)
    })

    test("#given reformatted calls #when evaluated #then they still match the pinned text", () => {
      const scan: ScanItem[] = [
        { path: "pkg/a.ts", content: "http2.connect(\n  baseUrl,\n);\nhttp2.connect( baseUrl );\n" },
      ]
      expect(evaluateShippedSource(scan, [pinnedCallEntry()])).toEqual({ offenders: [], stale: [] })
      // senpi#3116 L8: whitespace after `{` is stripped like whitespace before `}`.
      const braced: AllowlistEntry = { file: "pkg/a.ts", call: 'tls.connect({ host: "x" })', count: 3, reason: "x" }
      const reflowed: ScanItem[] = [
        {
          path: "pkg/a.ts",
          content: 'tls.connect({host: "x"});\ntls.connect({ host: "x" });\ntls.connect({\n  host: "x",\n});\n',
        },
      ]
      expect(evaluateShippedSource(reflowed, [braced])).toEqual({ offenders: [], stale: [] })
    })
  })

  test("#given the reviewed allowlist #then every entry has a reason and names a shipped file or an unbuilt runtime", () => {
    const shipped = new Set(collectShippedSourceFiles())
    for (const entry of ALLOWLIST) {
      expect(entry.reason.trim().length > 0, "allowlist entry without a reason: " + entry.file).toBe(true)
      expect(
        shipped.has(entry.file) || isKnownBuiltRuntime(entry.file),
        entry.file + ": stale allowlist entry (no longer shipped)",
      ).toBe(true)
    }
  })

  describe("the whole-tree check on a small corpus", () => {
    const corpus = mkdtempSync(path.join(tmpdir(), "tls-check-"))
    afterAll(() => rmSync(corpus, { recursive: true, force: true }))
    const write = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(corpus, file)), { recursive: true })
      writeFileSync(path.join(corpus, file), text)
    }
    write("a/clean.ts", "export const x = fetch('https://example.com')\n")
    write("a/pinned.ts", 'import tls from "node:tls"\nexport const s = tls.connect(options)\n')
    write("b/offender.ts", 'import https from "node:https"\nexport const r = https.request(options)\n')
    const pinned: AllowlistEntry = { file: "a/pinned.ts", call: "tls.connect(options)", count: 1, reason: "fixture" }
    const moduleAccess = (file: string): AllowlistEntry => ({
      file,
      call: findRawTlsClients(readFileSync(path.join(corpus, file), "utf8"), file)[0]?.text ?? "",
      count: 1,
      reason: "fixture",
    })
    const files = ["a/clean.ts", "a/pinned.ts", "b/offender.ts"]

    test("#given a corpus #then every listed file is scanned exactly once", () => {
      const result = checkShippedTree(corpus, files, [])
      expect([...result.scanned].sort()).toEqual([...files].sort())
      expect(new Set(result.scanned).size).toBe(files.length)
    })

    test("#given an unlisted raw client call #then it is an offender, and pinned calls are not", () => {
      const result = checkShippedTree(corpus, files, [pinned, moduleAccess("a/pinned.ts")])
      expect(result.offenders.length).toBeGreaterThan(0)
      expect(result.offenders.every((offender) => offender.startsWith("b/offender.ts:"))).toBe(true)
    })

    test("#given an allowlist entry whose call is gone #then it is reported stale", () => {
      const gone: AllowlistEntry = { file: "a/clean.ts", call: "tls.connect(options)", count: 1, reason: "fixture" }
      expect(checkShippedTree(corpus, files, [gone]).stale).toEqual([
        "a/clean.ts: expected tls.connect(options) x1, found x0",
      ])
    })

    test("#given a CI job that built only Senpi #then omitted pins are stale only for that build's outputs", () => {
      const senpi = "packages/omo-senpi/plugin/extensions/omo.js"
      const codex = "packages/omo-codex/scripts/install-dist/install-local.mjs"
      const result = checkShippedTree(
        corpus,
        files,
        [{ ...pinned, bundles: [codex, senpi] }, moduleAccess(pinned.file)],
        { ci: "true", builtRoots: ["packages/omo-senpi/plugin"] },
      )
      expect(result.stale).toEqual([`${senpi}: listed by the entry for ${pinned.file} but no longer scanned`])
    })
  })
})

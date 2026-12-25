// given / when / then
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { DoriSdkError } from "../src/kernel/dori-helpers.ts"
import {
  makeReceipt,
  parseDoneContract,
  receiptMatchesHead,
  receiptPathFor,
  scanVerdict,
  verifyDoneSignals,
  type DoneKind,
  type DoneSignal,
  type DoneSignalPorts,
} from "../src/features/dori-gate-core.ts"

function capture(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

function signal(kind: DoneKind, spec: string, line = 1): DoneSignal {
  return { kind, spec, raw: `Done = ${kind}: ${spec}`, line }
}

describe("scanVerdict", () => {
  test("#given one column-zero PASS line #when scanned #then ok with PASS and its line", () => {
    const result = scanVerdict("review notes\nVERDICT: PASS\nship it")
    expect(result).toEqual({ ok: true, verdict: "PASS", line: 2 })
  })

  test("#given one column-zero BLOCKED line with no space after the colon #when scanned #then ok with BLOCKED", () => {
    expect(scanVerdict("VERDICT:BLOCKED")).toEqual({ ok: true, verdict: "BLOCKED", line: 1 })
  })

  test("#given trailing spaces and CRLF endings #when scanned #then ok", () => {
    expect(scanVerdict("notes\r\nVERDICT: PASS  \r\n")).toEqual({ ok: true, verdict: "PASS", line: 2 })
  })

  test("#given no verdict line #when scanned #then missing_verdict", () => {
    const result = scanVerdict("all good\nnothing terminal here")
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("missing_verdict")
      expect(result.line).toBeUndefined()
    }
    expect(scanVerdict("").ok).toBe(false)
  })

  test("#given only an indented verdict #when scanned #then indented_verdict at that line", () => {
    const result = scanVerdict("notes\n  VERDICT: PASS")
    expect(result).toMatchObject({ ok: false, code: "indented_verdict", line: 2 })
  })

  test("#given only a tab-indented verdict #when scanned #then indented_verdict", () => {
    expect(scanVerdict("\tVERDICT: BLOCKED")).toMatchObject({ ok: false, code: "indented_verdict", line: 1 })
  })

  test.each([
    ["- VERDICT: PASS"],
    ["* VERDICT: PASS"],
    ["+ VERDICT: PASS"],
    ["1. VERDICT: PASS"],
    ["2) VERDICT: BLOCKED"],
    ["  - VERDICT: PASS"],
  ])("#given only bulleted verdict %s #when scanned #then bulleted_verdict", (line) => {
    expect(scanVerdict(line)).toMatchObject({ ok: false, code: "bulleted_verdict", line: 1 })
  })

  test("#given a valid verdict plus an indented verdict #when scanned #then indented_verdict poisons the scan", () => {
    const result = scanVerdict("VERDICT: PASS\n  VERDICT: PASS")
    expect(result).toMatchObject({ ok: false, code: "indented_verdict", line: 2 })
  })

  test("#given a valid verdict plus a bulleted verdict #when scanned #then bulleted_verdict poisons the scan", () => {
    const result = scanVerdict("- VERDICT: BLOCKED\nVERDICT: PASS")
    expect(result).toMatchObject({ ok: false, code: "bulleted_verdict", line: 1 })
  })

  test("#given an indented verdict before a bulleted verdict #when scanned #then bulleted_verdict wins by category precedence", () => {
    const result = scanVerdict(" VERDICT: PASS\n- VERDICT: PASS")
    expect(result).toMatchObject({ ok: false, code: "bulleted_verdict", line: 2 })
  })

  test("#given two valid verdicts with different values #when scanned #then conflicting_verdicts at the second line", () => {
    const result = scanVerdict("VERDICT: PASS\nnotes\nVERDICT: BLOCKED")
    expect(result).toMatchObject({ ok: false, code: "conflicting_verdicts", line: 3 })
  })

  test("#given two identical valid verdicts #when scanned #then duplicate_verdict at the second line", () => {
    const result = scanVerdict("VERDICT: PASS\nVERDICT: PASS")
    expect(result).toMatchObject({ ok: false, code: "duplicate_verdict", line: 2 })
  })

  test("#given a lowercase verdict label #when scanned #then it is ignored and the result is missing_verdict", () => {
    expect(scanVerdict("verdict: PASS")).toMatchObject({ ok: false, code: "missing_verdict" })
  })

  test("#given a lowercase verdict value #when scanned #then unknown_verdict_value", () => {
    expect(scanVerdict("VERDICT: pass")).toMatchObject({ ok: false, code: "unknown_verdict_value", line: 1 })
  })

  test("#given VERDICT: MAYBE at column zero #when scanned #then unknown_verdict_value", () => {
    expect(scanVerdict("VERDICT: MAYBE")).toMatchObject({ ok: false, code: "unknown_verdict_value", line: 1 })
  })

  test("#given a column-zero verdict with extra tokens #when scanned #then unknown_verdict_value", () => {
    expect(scanVerdict("VERDICT: PASS because tests passed")).toMatchObject({
      ok: false,
      code: "unknown_verdict_value",
      line: 1,
    })
  })

  test("#given a valid verdict plus an unknown column-zero verdict #when scanned #then unknown_verdict_value poisons the scan", () => {
    expect(scanVerdict("VERDICT: PASS\nVERDICT: MAYBE")).toMatchObject({ ok: false, code: "unknown_verdict_value", line: 2 })
  })

  test("#given VERDICT mid-sentence #when scanned #then it is ignored and the result is missing_verdict", () => {
    expect(scanVerdict("the VERDICT: PASS line above is the real one")).toMatchObject({ ok: false, code: "missing_verdict" })
  })
})

describe("parseDoneContract", () => {
  test.each([
    ["merged", "merged: 123", "123"],
    ["closed", "closed: 123", "123"],
    ["published", "published: 123", "123"],
    ["command", "command: bun test test/x.ts", "bun test test/x.ts"],
    ["file", "file: docs/report.md", "docs/report.md"],
    ["url", "url: https://example.com/release", "https://example.com/release"],
  ] as const)(
    "#given a Done line for kind %s #when parsed #then one signal with trimmed spec, raw, and line",
    (kind, body, spec) => {
      const text = `intro line\nDone = ${body}\noutro`
      const parsed = parseDoneContract(text)
      expect(parsed.problems).toEqual([])
      expect(parsed.signals).toEqual([{ kind, spec, raw: `Done = ${body}`, line: 2 }])
    },
  )

  test("#given flexible spacing around the equals sign #when parsed #then the signal is still recognized", () => {
    const parsed = parseDoneContract("Done=merged:42\n  Done =   file:   a/b.txt  ")
    expect(parsed.problems).toEqual([])
    expect(parsed.signals.map((entry) => [entry.kind, entry.spec, entry.line])).toEqual([
      ["merged", "42", 1],
      ["file", "a/b.txt", 2],
    ])
  })

  test("#given internal whitespace inside a command spec #when parsed #then internal spacing is preserved", () => {
    const parsed = parseDoneContract("Done = command: bun  test   test/x.ts")
    expect(parsed.signals[0]?.spec).toBe("bun  test   test/x.ts")
  })

  test("#given non-Done lines #when parsed #then they are ignored with no problems", () => {
    const parsed = parseDoneContract("done = merged: 1\nDone dealing: soon\nthe Done = merged: 2 case\nplain text")
    expect(parsed).toEqual({ signals: [], problems: [] })
  })

  test("#given an unknown Done kind #when parsed #then one problem naming the kind and no signal", () => {
    const parsed = parseDoneContract("Done = merged: 1\nDone = shipped: 2")
    expect(parsed.signals).toEqual([{ kind: "merged", spec: "1", raw: "Done = merged: 1", line: 1 }])
    expect(parsed.problems).toHaveLength(1)
    expect(parsed.problems[0]?.line).toBe(2)
    expect(parsed.problems[0]?.error).toContain('unknown Done kind "shipped"')
  })

  test("#given a Done line with an empty spec #when parsed #then one empty-spec problem", () => {
    const parsed = parseDoneContract("Done = url:   ")
    expect(parsed.signals).toEqual([])
    expect(parsed.problems).toHaveLength(1)
    expect(parsed.problems[0]?.line).toBe(1)
    expect(parsed.problems[0]?.error).toContain("empty spec")
  })

  test("#given a Done line without a colon #when parsed #then one malformed problem", () => {
    const parsed = parseDoneContract("Done = merged 123")
    expect(parsed.signals).toEqual([])
    expect(parsed.problems).toHaveLength(1)
    expect(parsed.problems[0]?.error).toContain("malformed Done line")
  })

  test("#given empty text #when parsed #then no signals and no problems", () => {
    expect(parseDoneContract("")).toEqual({ signals: [], problems: [] })
  })
})

describe("verifyDoneSignals", () => {
  test("#given a merged signal and prState merged #when verified #then ok", async () => {
    const seen: string[] = []
    const ports: DoneSignalPorts = {
      prState: (id) => {
        seen.push(id)
        return { state: "merged" }
      },
    }
    const result = await verifyDoneSignals([signal("merged", "123")], ports)
    expect(result.ok).toBe(true)
    expect(result.results[0]?.ok).toBe(true)
    expect(result.results[0]?.reason).toBeUndefined()
    expect(seen).toEqual(["123"])
  })

  test("#given a merged signal and prState open #when verified #then state_mismatch failure", async () => {
    const result = await verifyDoneSignals([signal("merged", "123")], { prState: async () => ({ state: "open" }) })
    expect(result.ok).toBe(false)
    expect(result.results[0]?.reason).toBe('state_mismatch: expected "merged", got "open"')
  })

  test("#given a closed signal and prState closed #when verified #then ok", async () => {
    const result = await verifyDoneSignals([signal("closed", "7")], { prState: () => ({ state: "closed" }) })
    expect(result.ok).toBe(true)
  })

  test("#given a closed signal and prState merged #when verified #then ok because merged satisfies closed", async () => {
    const result = await verifyDoneSignals([signal("closed", "7")], { prState: () => ({ state: "merged" }) })
    expect(result.ok).toBe(true)
  })

  test("#given a closed signal and prState open #when verified #then merged accepts merged only does not leak into closed failure text", async () => {
    const result = await verifyDoneSignals([signal("closed", "7")], { prState: () => ({ state: "open" }) })
    expect(result.ok).toBe(false)
    expect(result.results[0]?.reason).toBe('state_mismatch: expected "closed" or "merged", got "open"')
  })

  test("#given a published signal with a PR spec #when verified #then the prState merged rule decides", async () => {
    const urlCalls: string[] = []
    const ports: DoneSignalPorts = {
      prState: () => ({ state: "merged" }),
      urlFetch: (url) => {
        urlCalls.push(url)
        return { ok: false, status: 500 }
      },
    }
    const result = await verifyDoneSignals([signal("published", "99")], ports)
    expect(result.ok).toBe(true)
    expect(urlCalls).toEqual([])
  })

  test("#given a published signal with an https spec #when verified #then urlFetch decides and prState is not called", async () => {
    const prCalls: string[] = []
    const result = await verifyDoneSignals([signal("published", "https://example.com/r1")], {
      prState: (id) => {
        prCalls.push(id)
        return { state: "open" }
      },
      urlFetch: (url) => {
        expect(url).toBe("https://example.com/r1")
        return { ok: true, status: 200 }
      },
    })
    expect(result.ok).toBe(true)
    expect(prCalls).toEqual([])
  })

  test("#given a published URL signal whose fetch is not ok #when verified #then url_not_ok with the status", async () => {
    const result = await verifyDoneSignals([signal("published", "http://example.com/r")], {
      urlFetch: () => ({ ok: false, status: 503 }),
    })
    expect(result.ok).toBe(false)
    expect(result.results[0]?.reason).toBe("url_not_ok: status 503")
  })

  test("#given a command signal #when verified #then commandRun receives the exact naive-split argv", async () => {
    const calls: string[][] = []
    const result = await verifyDoneSignals([signal("command", "bun test test/x.ts")], {
      commandRun: (argv) => {
        calls.push([...argv])
        return { exitCode: 0 }
      },
    })
    expect(result.ok).toBe(true)
    expect(calls).toEqual([["bun", "test", "test/x.ts"]])
  })

  test("#given a command spec containing quotes #when verified #then quotes stay inside tokens (no quoting support)", async () => {
    const calls: string[][] = []
    await verifyDoneSignals([signal("command", 'echo "a b"')], {
      commandRun: (argv) => {
        calls.push([...argv])
        return { exitCode: 0 }
      },
    })
    expect(calls).toEqual([["echo", '"a', 'b"']])
  })

  test("#given a command with a nonzero exit #when verified #then command_exit_nonzero failure", async () => {
    const result = await verifyDoneSignals([signal("command", "false")], { commandRun: () => ({ exitCode: 3 }) })
    expect(result.ok).toBe(false)
    expect(result.results[0]?.reason).toBe("command_exit_nonzero: exitCode 3")
  })

  test("#given a command signal with a blank spec #when verified #then empty_command failure and the port is not called", async () => {
    let called = false
    const blank: DoneSignal = { kind: "command", spec: "   ", raw: "Done = command:", line: 1 }
    const result = await verifyDoneSignals([blank], {
      commandRun: () => {
        called = true
        return { exitCode: 0 }
      },
    })
    expect(called).toBe(false)
    expect(result.results[0]?.reason).toContain("empty_command")
  })

  test("#given a file signal that exists #when verified #then ok", async () => {
    const result = await verifyDoneSignals([signal("file", "docs/report.md")], { fileExists: async () => true })
    expect(result.ok).toBe(true)
  })

  test("#given a file signal that is missing #when verified #then file_not_found failure naming the spec", async () => {
    const result = await verifyDoneSignals([signal("file", "docs/report.md")], { fileExists: () => false })
    expect(result.ok).toBe(false)
    expect(result.results[0]?.reason).toBe("file_not_found: docs/report.md")
  })

  test("#given a url signal that is ok #when verified #then ok", async () => {
    const result = await verifyDoneSignals([signal("url", "https://example.com/ok")], {
      urlFetch: () => ({ ok: true, status: 200 }),
    })
    expect(result.ok).toBe(true)
  })

  test("#given a url signal that is not ok #when verified #then url_not_ok with the status", async () => {
    const result = await verifyDoneSignals([signal("url", "https://example.com/gone")], {
      urlFetch: () => ({ ok: false, status: 404 }),
    })
    expect(result.results[0]?.reason).toBe("url_not_ok: status 404")
  })

  test("#given a port that throws #when verified #then that signal fails port_unavailable and later signals still run", async () => {
    const result = await verifyDoneSignals([signal("merged", "1"), signal("file", "a.txt")], {
      prState: () => {
        throw new Error("gh missing")
      },
      fileExists: () => true,
    })
    expect(result.ok).toBe(false)
    expect(result.results).toHaveLength(2)
    expect(result.results[0]?.reason).toBe("port_unavailable: gh missing")
    expect(result.results[1]?.ok).toBe(true)
  })

  test("#given a missing port #when verified #then port_unavailable naming the port", async () => {
    const result = await verifyDoneSignals([signal("url", "https://example.com/x")], {})
    expect(result.ok).toBe(false)
    expect(result.results[0]?.reason).toBe("port_unavailable: urlFetch port is not available")
  })

  test("#given duplicate signals #when verified #then the port is called once per signal (no caching)", async () => {
    let calls = 0
    const result = await verifyDoneSignals([signal("merged", "5"), signal("merged", "5")], {
      prState: () => {
        calls += 1
        return { state: "merged" }
      },
    })
    expect(result.ok).toBe(true)
    expect(calls).toBe(2)
  })

  test("#given a port whose answer changes between calls #when verified twice #then the second verification re-reads live state", async () => {
    let calls = 0
    const ports: DoneSignalPorts = {
      prState: () => {
        calls += 1
        return { state: calls === 1 ? "open" : "merged" }
      },
    }
    const signals = [signal("merged", "5")]
    const first = await verifyDoneSignals(signals, ports)
    const second = await verifyDoneSignals(signals, ports)
    expect(first.ok).toBe(false)
    expect(second.ok).toBe(true)
    expect(calls).toBe(2)
  })

  test("#given no signals #when verified #then ok vacuously with empty results", async () => {
    expect(await verifyDoneSignals([], {})).toEqual({ ok: true, results: [] })
  })

  test("#given parsed signals end to end #when verified #then parse and verify compose", async () => {
    const parsed = parseDoneContract("Done = merged: 10\nDone = file: README.md")
    expect(parsed.problems).toEqual([])
    const result = await verifyDoneSignals(parsed.signals, {
      prState: () => ({ state: "merged" }),
      fileExists: () => true,
    })
    expect(result.ok).toBe(true)
    expect(result.results.map((entry) => entry.signal.kind)).toEqual(["merged", "file"])
  })
})

describe("gate receipts", () => {
  test("#given a fixed at value #when makeReceipt runs #then a normalized record with copied checks", () => {
    const checks = [
      { name: " ci ", state: " pass " },
      { name: "lint", state: "pass" },
    ]
    const receipt = makeReceipt({ pr: "123", headSha: "abc1234", checks, verdict: "PASS", at: "2026-12-13T10:00:00Z" })
    expect(receipt).toEqual({
      pr: "123",
      headSha: "abc1234",
      checks: [
        { name: "ci", state: "pass" },
        { name: "lint", state: "pass" },
      ],
      verdict: "PASS",
      createdAt: "2026-12-13T10:00:00.000Z",
    })
    const firstCheck = checks[0]
    if (firstCheck !== undefined) firstCheck.name = "mutated"
    expect(receipt.checks[0]?.name).toBe("ci")
  })

  test("#given an epoch-ms at value #when makeReceipt runs #then createdAt is its ISO form", () => {
    const receipt = makeReceipt({ pr: "1", headSha: "deadbee", checks: [], verdict: "BLOCKED", at: 0 })
    expect(receipt.createdAt).toBe("1970-01-01T00:00:00.000Z")
    expect(receipt.verdict).toBe("BLOCKED")
  })

  test("#given no at value #when makeReceipt runs #then createdAt is a valid timestamp", () => {
    const receipt = makeReceipt({ pr: "1", headSha: "deadbee", checks: [], verdict: "PASS" })
    expect(Number.isNaN(Date.parse(receipt.createdAt))).toBe(false)
  })

  test("#given an invalid verdict #when makeReceipt runs #then DoriSdkError with code invalid_receipt_verdict", () => {
    const err = capture(() =>
      makeReceipt({
        pr: "1",
        headSha: "deadbee",
        checks: [],
        verdict: "MAYBE" as never,
      }),
    )
    expect(err).toBeInstanceOf(DoriSdkError)
    expect(err).toMatchObject({ kind: "usage", code: "invalid_receipt_verdict" })
  })

  test("#given a check with a blank name #when makeReceipt runs #then DoriSdkError with code invalid_receipt_check", () => {
    const err = capture(() =>
      makeReceipt({ pr: "1", headSha: "deadbee", checks: [{ name: "  ", state: "pass" }], verdict: "PASS" }),
    )
    expect(err).toBeInstanceOf(DoriSdkError)
    expect(err).toMatchObject({ code: "invalid_receipt_check" })
  })

  test("#given a traversal pr #when makeReceipt runs #then DoriSdkError with code invalid_receipt_pr", () => {
    const err = capture(() => makeReceipt({ pr: "../evil", headSha: "deadbee", checks: [], verdict: "PASS" }))
    expect(err).toBeInstanceOf(DoriSdkError)
    expect(err).toMatchObject({ kind: "usage", code: "invalid_receipt_pr" })
  })

  test("#given a receipt and its exact head #when matched #then true, and a different head true only on exact equality", () => {
    const receipt = makeReceipt({ pr: "9", headSha: "AbC1234", checks: [], verdict: "PASS", at: 0 })
    expect(receiptMatchesHead(receipt, "AbC1234")).toBe(true)
    expect(receiptMatchesHead(receipt, "abc1234")).toBe(false)
    expect(receiptMatchesHead(receipt, "AbC1235")).toBe(false)
    expect(receiptMatchesHead(receipt, "")).toBe(false)
  })

  test("#given a dataDir, pr, and head #when receiptPathFor runs #then the dori receipts path", () => {
    expect(receiptPathFor("/data", "123", "abc1234")).toBe(join("/data", "dori", "receipts", "123@abc1234.json"))
  })

  test.each(["../evil", "a/b", "a\\b", "a@b", "a b", "..", ".hidden", "a..b", ""])(
    "#given unsafe pr %j #when receiptPathFor runs #then DoriSdkError invalid_receipt_pr",
    (pr) => {
      const err = capture(() => receiptPathFor("/data", pr, "abc1234"))
      expect(err).toBeInstanceOf(DoriSdkError)
      expect(err).toMatchObject({ code: "invalid_receipt_pr" })
    },
  )

  test.each(["../evil", "a/b", "a\\b", "a@b", "a b", "..", "-lead", "a..b", ""])(
    "#given unsafe headSha %j #when receiptPathFor runs #then DoriSdkError invalid_receipt_head_sha",
    (headSha) => {
      const err = capture(() => receiptPathFor("/data", "123", headSha))
      expect(err).toBeInstanceOf(DoriSdkError)
      expect(err).toMatchObject({ code: "invalid_receipt_head_sha" })
    },
  )

  test("#given an empty dataDir #when receiptPathFor runs #then DoriSdkError invalid_receipt_data_dir", () => {
    const err = capture(() => receiptPathFor("  ", "123", "abc1234"))
    expect(err).toBeInstanceOf(DoriSdkError)
    expect(err).toMatchObject({ code: "invalid_receipt_data_dir" })
  })

  test("#given a receipt round trip #when its path is derived #then the filename carries pr and head and matches that head", () => {
    const receipt = makeReceipt({ pr: "42", headSha: "cafef00d", checks: [{ name: "ci", state: "pass" }], verdict: "PASS", at: 0 })
    const path = receiptPathFor("/data/root", receipt.pr, receipt.headSha)
    expect(path.endsWith(join("dori", "receipts", "42@cafef00d.json"))).toBe(true)
    expect(receiptMatchesHead(receipt, "cafef00d")).toBe(true)
    expect(receiptMatchesHead(receipt, "otherhead")).toBe(false)
  })
})

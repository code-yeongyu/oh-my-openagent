import { afterAll, describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  THREAD_TAIL_DEFAULT_ITEMS,
  THREAD_TAIL_MAX_ITEMS,
  readTranscript,
  type JsonValue,
  type ThreadReadSourceRef,
  type ThreadTranscriptReadResult,
} from "./reader"
import { THREAD_READ_MAX_BYTES } from "./index"
import { contextTail } from "./remote/context-tail"
import type { JsonObject } from "./remote/ports"
import { senpiProjector } from "./thread-remote-entries-fixture"

// ---------------------------------------------------------------------------
// Real temp files: every jsonl case below writes actual bytes to disk under a
// mkdtemp directory and reads them back through the module under test. The fs
// layer is never mocked, so truncation, mid-read mutation, and non-UTF8 bytes
// exercise the same syscalls the shipped reader will.
// ---------------------------------------------------------------------------

const TEMP_DIRS: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "thread-reader-"))
  TEMP_DIRS.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true })
})

type Entry = Record<string, JsonValue>

function sessionHeader(id = "sess-1"): Entry {
  return { type: "session", version: 3, id, timestamp: "2026-08-23T00:00:00.000Z", cwd: "/virtual/caller" }
}

/** A session message entry shaped like the real append-only JSONL tree. */
function messageEntry(index: number, filler = ""): Entry {
  return {
    type: "message",
    id: `e${index}`,
    parentId: index === 0 ? null : `e${index - 1}`,
    timestamp: `2026-08-23T00:00:${String(index).padStart(2, "0")}.000Z`,
    message: { role: index % 2 === 0 ? "user" : "assistant", content: `item-${index}${filler}` },
  }
}

function writeJsonl(dir: string, name: string, lines: readonly (Entry | string)[]): string {
  const path = join(dir, name)
  const text = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")
  writeFileSync(path, lines.length === 0 ? "" : `${text}\n`)
  return path
}

function jsonlSource(
  path: string,
  extra: Partial<Extract<ThreadReadSourceRef, { kind: "jsonl" }>> = {},
): ThreadReadSourceRef {
  return { kind: "jsonl", path, ...extra }
}

function expectOk(result: ThreadTranscriptReadResult): Extract<ThreadTranscriptReadResult, { kind: "ok" }> {
  if (result.kind !== "ok")
    throw new Error(
      result.kind === "error"
        ? `expected ok, got error ${result.error.code}: ${result.error.message}`
        : `expected ok, got ${result.kind}`,
    )
  return result
}

function expectError(result: ThreadTranscriptReadResult): Extract<ThreadTranscriptReadResult, { kind: "error" }> {
  if (result.kind !== "error") throw new Error(`expected error, got ${result.kind}`)
  return result
}

function idOf(item: unknown): string {
  return String((item as { id?: unknown }).id)
}

/** Every error branch must name a recovery action (R7). */
function expectNextAction(result: ThreadTranscriptReadResult): string {
  const error = expectError(result)
  expect(error.error.next_action.length).toBeGreaterThan(0)
  return error.error.next_action
}

// ---------------------------------------------------------------------------

describe("readTranscript tail mode", () => {
  test("returns the last N entries in file order and marks the jsonl source", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "tail.jsonl", [
      sessionHeader(),
      ...Array.from({ length: 10 }, (_, i) => messageEntry(i)),
    ])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 4 }))

    expect(result.source).toBe("session_jsonl")
    expect(result.items.map(idOf)).toEqual(["e6", "e7", "e8", "e9"])
    expect(result.truncated).toBe(false)
    expect(result.next_cursor).toBeNull()
    expect(result.skipped_lines).toBe(0)
  })

  test("defaults to the last 60 items and never exceeds the 200 cap", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "big-tail.jsonl", [
      sessionHeader(),
      ...Array.from({ length: 300 }, (_, i) => messageEntry(i)),
    ])

    const defaulted = expectOk(readTranscript(jsonlSource(path), { mode: "tail" }))
    expect(defaulted.items.length).toBe(60)
    expect(idOf(defaulted.items[defaulted.items.length - 1])).toBe("e299")

    const overCap = readTranscript(jsonlSource(path), { mode: "tail", tail_items: THREAD_TAIL_MAX_ITEMS + 1 })
    const failure = expectError(overCap)
    expect(failure.error.code).toBe("invalid_arguments")
    expectNextAction(overCap)

    const atCap = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: THREAD_TAIL_MAX_ITEMS }))
    expect(atCap.items.length).toBe(200)
  })

  test("a budget smaller than the window returns the newest entries in file order, and next_cursor pages older ones until the window start", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 30 }, (_, i) => messageEntry(i, "y".repeat(400)))]
    const path = writeJsonl(dir, "tail-budget.jsonl", entries)

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 20, max_bytes: 2048 }))
    expect(first.items.length).toBeGreaterThan(0)
    expect(idOf(first.items[first.items.length - 1])).toBe("e29")
    expect(first.truncated).toBe(true)

    const pages: string[][] = [first.items.map(idOf)]
    let cursor = first.next_cursor
    while (cursor !== null) {
      const page = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 2048, cursor }))
      expect(page.items.length).toBeGreaterThan(0)
      pages.push(page.items.map(idOf))
      cursor = page.next_cursor
      expect(page.truncated).toBe(cursor !== null)
      expect(pages.length).toBeLessThan(100)
    }
    expect(pages.length).toBeGreaterThan(2)
    expect(pages.reverse().flat()).toEqual(entries.slice(-20).map(idOf))
  })

  test("#14418: a tail read of a large session file reads its window from the end, not the whole file", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 3000 }, (_, i) => messageEntry(i, "z".repeat(2000)))]
    const path = writeJsonl(dir, "large.jsonl", entries)
    const fileBytes = fs.statSync(path).size

    const reads = spyOn(fs, "readSync")
    try {
      const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", max_bytes: THREAD_READ_MAX_BYTES }))
      expect(result.items.map(idOf)).toEqual(entries.slice(-THREAD_TAIL_DEFAULT_ITEMS).map(idOf))
      const bytes = reads.mock.results.reduce(
        (sum, read) => sum + (read.type === "return" && typeof read.value === "number" ? read.value : 0),
        0,
      )
      // The window's 60 entries of ~2 KB each, plus at most one chunk read past the window's first line.
      expect(bytes).toBeLessThan(THREAD_TAIL_DEFAULT_ITEMS * 2200 + 65536)
      expect(bytes).toBeLessThan(fileBytes / 10)
      // The older entries were never read, so the read cannot count them.
      expect(result.total_items).toBeNull()
    } finally {
      reads.mockRestore()
    }
  })

  test("a tail read rebuilds lines longer than a read chunk and multi-byte text split across chunks", () => {
    const dir = makeTempDir()
    const long = { ...messageEntry(1), message: { role: "assistant", content: "한글".repeat(70_000) } }
    const entries = [sessionHeader(), messageEntry(0), long, messageEntry(2), "{ torn", messageEntry(3)]
    const path = writeJsonl(dir, "long-line.jsonl", entries)

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", max_bytes: THREAD_READ_MAX_BYTES }))
    expect(result.items).toEqual(entries.filter((entry) => typeof entry !== "string") as Entry[])
    expect(result.total_items).toBe(5)
    expect(result.skipped_lines).toBe(1)
  })

  test("the cursor of a session file's tail window goes stale when the file is appended under it", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 30 }, (_, i) => messageEntry(i, "y".repeat(400)))]
    const path = writeJsonl(dir, "tail-stale.jsonl", entries)

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 20, max_bytes: 2048 }))
    const cursor = first.next_cursor as string
    expect(
      expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 2048, cursor })).items.length,
    ).toBeGreaterThan(0)

    appendFileSync(path, `${JSON.stringify(messageEntry(30))}\n`)
    const result = readTranscript(jsonlSource(path), { mode: "page", max_bytes: 2048, cursor })
    expect(expectError(result).error.code).toBe("cursor_stale")
    expectNextAction(result)
  })

  test("a tail shorter than the transcript is not a truncation of the byte budget", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "short-tail.jsonl", [sessionHeader(), messageEntry(0), messageEntry(1)])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 1 }))
    expect(result.items.map(idOf)).toEqual(["e1"])
    expect(result.truncated).toBe(false)
  })
})

describe("readTranscript status mode", () => {
  test("reports metadata without returning items", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "status.jsonl", [sessionHeader(), messageEntry(0), messageEntry(1), messageEntry(2)])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "status" }))

    expect(result.items).toEqual([])
    expect(result.total_items).toBeNull()
    expect(result.truncated).toBe(false)
    expect(result.next_cursor).toBeNull()
    expect(result.encoded_bytes).toBe(0)
    expect(result.source).toBe("session_jsonl")
  })
})

describe("readTranscript page mode", () => {
  test("walks every item exactly once across cursor-driven pages", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 40 }, (_, i) => messageEntry(i, "x".repeat(200)))]
    const path = writeJsonl(dir, "page.jsonl", entries)

    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = expectOk(
        readTranscript(jsonlSource(path), { mode: "page", max_bytes: 2048, ...(cursor === null ? {} : { cursor }) }),
      )
      expect(page.items.length).toBeGreaterThan(0)
      for (const item of page.items) seen.push(idOf(item))
      cursor = page.next_cursor
      expect(page.truncated).toBe(cursor !== null)
      pages += 1
      expect(pages).toBeLessThan(100)
    } while (cursor !== null)

    expect(pages).toBeGreaterThan(1)
    expect(seen).toEqual(entries.map(idOf))
    expect(new Set(seen).size).toBe(seen.length)
  })

  test("a page starting past the end returns zero items and no cursor", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "page-end.jsonl", [sessionHeader(), messageEntry(0)])

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "page" }))
    expect(first.items.length).toBe(2)
    expect(first.next_cursor).toBeNull()
    expect(first.truncated).toBe(false)
  })
})

describe("readTranscript byte budget", () => {
  test("truncates at the budget and the next_cursor resumes exactly after the cut item", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 30 }, (_, i) => messageEntry(i, "y".repeat(400)))]
    const path = writeJsonl(dir, "budget.jsonl", entries)

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 4096 }))
    expect(first.truncated).toBe(true)
    expect(first.next_cursor).not.toBeNull()
    expect(first.encoded_bytes).toBeLessThanOrEqual(4096)
    expect(first.encoded_bytes).toBeGreaterThan(0)

    const lastId = idOf(first.items[first.items.length - 1])
    const expectedNext = entries[entries.map(idOf).indexOf(lastId) + 1]

    const second = expectOk(
      readTranscript(jsonlSource(path), { mode: "page", max_bytes: 4096, cursor: first.next_cursor as string }),
    )
    expect(idOf(second.items[0])).toBe(idOf(expectedNext))
  })

  test("defaults to the 128 KiB budget and rejects a request above the 1 MiB hard cap", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "cap.jsonl", [sessionHeader(), messageEntry(0)])

    const defaulted = expectOk(readTranscript(jsonlSource(path), { mode: "page" }))
    expect(defaulted.max_bytes).toBe(128 * 1024)

    const atCap = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: THREAD_READ_MAX_BYTES }))
    expect(atCap.max_bytes).toBe(1024 * 1024)

    const overCap = readTranscript(jsonlSource(path), { mode: "page", max_bytes: THREAD_READ_MAX_BYTES + 1 })
    const failure = expectError(overCap)
    expect(failure.error.code).toBe("message_too_large")
    expectNextAction(overCap)
  })

  test("a single item larger than the budget is still returned so a page always advances", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "huge-item.jsonl", [sessionHeader(), messageEntry(0, "z".repeat(20_000))])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 1024 }))
    expect(result.items.length).toBe(1)
    expect(result.next_cursor).not.toBeNull()

    const second = expectOk(
      readTranscript(jsonlSource(path), { mode: "page", max_bytes: 1024, cursor: result.next_cursor as string }),
    )
    expect(idOf(second.items[0])).toBe("e0")
  })

  test("the 1 MiB hard cap bounds a transcript far larger than the cap", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 400 }, (_, i) => messageEntry(i, "q".repeat(6000)))]
    const path = writeJsonl(dir, "over-cap.jsonl", entries)

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: THREAD_READ_MAX_BYTES }))
    expect(result.encoded_bytes).toBeLessThanOrEqual(THREAD_READ_MAX_BYTES)
    expect(result.truncated).toBe(true)
    expect(result.next_cursor).not.toBeNull()
    expect(result.items.length).toBeLessThan(entries.length)
  })
})

describe("readTranscript empty and missing sources", () => {
  test("an empty, unflushed session file reads as an empty result, not an error", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "unflushed.jsonl", [])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail" }))
    expect(result.items).toEqual([])
    expect(result.total_items).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.next_cursor).toBeNull()
    expect(result.source).toBe("session_jsonl")
  })

  test("a header-only session file reads as one item", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "header-only.jsonl", [sessionHeader()])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail" }))
    expect(result.items.length).toBe(1)
  })

  test("a missing file is not_found with recovery guidance", () => {
    const dir = makeTempDir()
    const result = readTranscript(jsonlSource(join(dir, "absent.jsonl")), { mode: "tail" })

    const failure = expectError(result)
    expect(failure.error.code).toBe("not_found")
    expect(expectNextAction(result)).toMatch(/thread_list/)
  })
})

describe("readTranscript cursor handling", () => {
  test("a malformed cursor string is cursor_invalid, never a throw", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "cursor-bad.jsonl", [sessionHeader(), messageEntry(0)])

    for (const cursor of ["", "not-a-cursor", "!!!!", "e30=", Buffer.from("{}").toString("base64url"), "0:0:0"]) {
      const result = readTranscript(jsonlSource(path), { mode: "page", cursor })
      const failure = expectError(result)
      expect(failure.error.code).toBe("cursor_invalid")
      expectNextAction(result)
    }
  })

  test("a cursor whose revision moved is cursor_stale (file appended under it)", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 20 }, (_, i) => messageEntry(i, "w".repeat(300)))]
    const path = writeJsonl(dir, "stale-append.jsonl", entries)

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 2048 }))
    expect(first.next_cursor).not.toBeNull()

    writeJsonl(dir, "stale-append.jsonl", [...entries, messageEntry(99, "w".repeat(300))])

    const result = readTranscript(jsonlSource(path), {
      mode: "page",
      max_bytes: 2048,
      cursor: first.next_cursor as string,
    })
    const failure = expectError(result)
    expect(failure.error.code).toBe("cursor_stale")
    expectNextAction(result)
  })

  test("a cursor into a file truncated underneath it is cursor_stale", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 20 }, (_, i) => messageEntry(i, "w".repeat(300)))]
    const path = writeJsonl(dir, "stale-truncate.jsonl", entries)

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 2048 }))
    writeJsonl(dir, "stale-truncate.jsonl", entries.slice(0, 3))

    const result = readTranscript(jsonlSource(path), {
      mode: "page",
      max_bytes: 2048,
      cursor: first.next_cursor as string,
    })
    const failure = expectError(result)
    expect(failure.error.code).toBe("cursor_stale")
  })

  test("a middle-entry rewrite with the same count and final entry is cursor_stale", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 20 }, (_, i) => messageEntry(i, "w".repeat(300)))]
    const path = writeJsonl(dir, "stale-middle-rewrite.jsonl", entries)

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 2048 }))
    const rewritten = entries.map((entry, index) =>
      index === 5 ? { ...entry, timestamp: "2026-08-24T00:00:05.000Z" } : entry,
    )
    writeJsonl(dir, "stale-middle-rewrite.jsonl", rewritten)

    const result = readTranscript(jsonlSource(path), {
      mode: "page",
      max_bytes: 2048,
      cursor: first.next_cursor as string,
    })
    const failure = expectError(result)
    expect(failure.error.code).toBe("cursor_stale")
  })

  test("an unchanged file keeps the cursor valid across repeated reads", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 12 }, (_, i) => messageEntry(i, "w".repeat(300)))]
    const path = writeJsonl(dir, "stable.jsonl", entries)

    const first = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 1500 }))
    const cursor = first.next_cursor as string
    const a = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 1500, cursor }))
    const b = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 1500, cursor }))
    expect(a.items.map(idOf)).toEqual(b.items.map(idOf))
  })
})

describe("readTranscript malformed input tolerance", () => {
  test("malformed JSONL lines are skipped and counted, never crash the read", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "malformed.jsonl", [
      sessionHeader(),
      messageEntry(0),
      "{ this is not json",
      messageEntry(1),
      "[unterminated",
      "   ",
      messageEntry(2),
    ])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 10 }))
    expect(result.items.map(idOf)).toEqual(["sess-1", "e0", "e1", "e2"])
    expect(result.skipped_lines).toBe(2)
  })

  test("a non-object JSON line is skipped like a malformed one", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "scalar-lines.jsonl", [sessionHeader(), "42", '"a string"', "null", messageEntry(0)])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 10 }))
    expect(result.items.map(idOf)).toEqual(["sess-1", "e0"])
    expect(result.skipped_lines).toBe(3)
  })

  test("non-UTF8 bytes in the file do not crash the read", () => {
    const dir = makeTempDir()
    const path = join(dir, "binary.jsonl")
    const good = Buffer.from(`${JSON.stringify(sessionHeader())}\n`, "utf8")
    const garbage = Buffer.from([0xff, 0xfe, 0xff, 0x00, 0x80, 0x0a])
    const alsoGood = Buffer.from(`${JSON.stringify(messageEntry(0))}\n`, "utf8")
    writeFileSync(path, Buffer.concat([good, garbage, alsoGood]))

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 10 }))
    expect(result.items.map(idOf)).toEqual(["sess-1", "e0"])
    expect(result.skipped_lines).toBeGreaterThanOrEqual(1)
  })
})

describe("readTranscript argument validation", () => {
  test("a negative, zero, fractional, or huge tail_items is invalid_arguments", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "args.jsonl", [sessionHeader(), messageEntry(0)])

    for (const tail_items of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000]) {
      const result = readTranscript(jsonlSource(path), { mode: "tail", tail_items })
      const failure = expectError(result)
      expect(failure.error.code).toBe("invalid_arguments")
      expectNextAction(result)
    }
  })

  test("a non-positive or fractional max_bytes is invalid_arguments", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "args-bytes.jsonl", [sessionHeader(), messageEntry(0)])

    for (const max_bytes of [0, -5, 12.5, Number.NaN]) {
      const result = readTranscript(jsonlSource(path), { mode: "page", max_bytes })
      const failure = expectError(result)
      expect(failure.error.code).toBe("invalid_arguments")
    }
  })

  test("an unknown mode is invalid_arguments", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "args-mode.jsonl", [sessionHeader()])

    const result = readTranscript(jsonlSource(path), { mode: "sideways" as unknown as "tail" })
    expect(expectError(result).error.code).toBe("invalid_arguments")
  })
})

describe("readTranscript source reporting", () => {
  test("a live host source answers as live_host and is never source_incomplete", () => {
    const entries = [sessionHeader(), messageEntry(0), messageEntry(1)]
    const source: ThreadReadSourceRef = { kind: "live", entries: () => entries }

    const result = expectOk(readTranscript(source, { mode: "tail", tail_items: 2 }))
    expect(result.source).toBe("live_host")
    expect(result.items.map(idOf)).toEqual(["e0", "e1"])
    expect(result.source_incomplete).toBe(false)
    expect(result.skipped_lines).toBe(0)
  })

  test("a live provider that yields nothing is an empty result, not an error", () => {
    const source: ThreadReadSourceRef = { kind: "live", entries: () => [] }
    const result = expectOk(readTranscript(source, { mode: "tail" }))
    expect(result.items).toEqual([])
    expect(result.source).toBe("live_host")
  })

  test("the jsonl path reports source_incomplete when no live host holds the session", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "restart.jsonl", [sessionHeader(), messageEntry(0)])

    // Restart-shaped: the process that held the in-memory turn log is gone, so
    // the durable JSONL is the only truth and the reconstruction is partial.
    const restarted = expectOk(readTranscript(jsonlSource(path, { live_host_present: false }), { mode: "tail" }))
    expect(restarted.source).toBe("session_jsonl")
    expect(restarted.source_incomplete).toBe(true)

    // A host is alive but the caller chose the durable file: nothing is missing.
    const hosted = expectOk(readTranscript(jsonlSource(path, { live_host_present: true }), { mode: "tail" }))
    expect(hosted.source_incomplete).toBe(false)
  })

  test("live and jsonl sources over the same entries return identical items", () => {
    const dir = makeTempDir()
    const entries = [sessionHeader(), ...Array.from({ length: 6 }, (_, i) => messageEntry(i))]
    const path = writeJsonl(dir, "parity.jsonl", entries)

    const fromFile = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 5 }))
    const fromLive = expectOk(readTranscript({ kind: "live", entries: () => entries }, { mode: "tail", tail_items: 5 }))
    expect(fromLive.items).toEqual(fromFile.items)
  })

  test("items are the raw JSONL entry objects, not restyled", () => {
    const dir = makeTempDir()
    const entry = messageEntry(0)
    const path = writeJsonl(dir, "raw.jsonl", [sessionHeader(), entry])

    const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", tail_items: 1 }))
    expect(result.items[0]).toEqual(entry)
  })
})

describe("readTranscript bounded file window", () => {
  test("decides the tail byte window before opening and never reads beyond 1 MiB", () => {
    const path = writeJsonl(makeTempDir(), "bounded.jsonl", ["x".repeat(3 * THREAD_READ_MAX_BYTES), messageEntry(0)])
    const size = fs.statSync(path).size
    const stat = spyOn(fs, "statSync")
    const open = spyOn(fs, "openSync")
    const reads = spyOn(fs, "readSync")
    try {
      const result = expectOk(readTranscript(jsonlSource(path), { mode: "tail", max_bytes: 1024 }))
      expect(result.items.map(idOf)).toEqual(["e0"])
      const bytes = reads.mock.results.reduce(
        (sum, r) => sum + (r.type === "return" && typeof r.value === "number" ? r.value : 0),
        0,
      )
      expect(bytes).toBeLessThanOrEqual(THREAD_READ_MAX_BYTES)
      expect(result.total_items).toBeNull()
      expect(stat.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0] ?? 0)
      for (const call of reads.mock.calls)
        expect(Number(Array.from(call).at(4))).toBeGreaterThanOrEqual(size - THREAD_READ_MAX_BYTES)
    } finally {
      reads.mockRestore()
      open.mockRestore()
      stat.mockRestore()
    }
  })

  test("bounds a tail containing only malformed lines", () => {
    const path = writeJsonl(makeTempDir(), "malformed-window.jsonl", ["bad\n".repeat(THREAD_READ_MAX_BYTES)])
    const reads = spyOn(fs, "readSync")
    try {
      const result = readTranscript(jsonlSource(path), { mode: "tail" })
      const bytes = reads.mock.results.reduce(
        (sum, r) => sum + (r.type === "return" && typeof r.value === "number" ? r.value : 0),
        0,
      )
      expect(bytes).toBeLessThanOrEqual(THREAD_READ_MAX_BYTES)
      expect(expectError(result).error.code).toBe("message_too_large")
    } finally {
      reads.mockRestore()
    }
  })

  test("rejects an oversized cursor window before opening the file", () => {
    const path = writeJsonl(makeTempDir(), "forged.jsonl", [messageEntry(0)])
    const open = spyOn(fs, "openSync")
    try {
      const cursor = Buffer.from("t1t:123.abc:1:201").toString("base64url")
      const result = readTranscript(jsonlSource(path), { mode: "page", cursor })
      expect(open).not.toHaveBeenCalled()
      expect(expectError(result).error.code).toBe("cursor_invalid")
    } finally {
      open.mockRestore()
    }
  })

  test("status stats a file without opening or reading its contents", () => {
    const path = writeJsonl(makeTempDir(), "metadata.jsonl", [messageEntry(0)])
    const open = spyOn(fs, "openSync")
    const reads = spyOn(fs, "readSync")
    const stat = spyOn(fs, "statSync")
    try {
      const result = expectOk(readTranscript(jsonlSource(path), { mode: "status" }))
      expect(open).not.toHaveBeenCalled()
      expect(reads).not.toHaveBeenCalled()
      expect(stat).toHaveBeenCalledWith(path)
      expect(result.items).toEqual([])
      expect(result.total_items).toBeNull()
      expect(result.skipped_lines).toBe(0)
    } finally {
      stat.mockRestore()
      reads.mockRestore()
      open.mockRestore()
    }
  })

  test("status with a tail cursor remains metadata only", () => {
    const path = writeJsonl(makeTempDir(), "status-cursor.jsonl", [messageEntry(0), messageEntry(1)])
    const first = expectOk(readTranscript(jsonlSource(path), { max_bytes: 1 }))
    if (first.next_cursor === null) throw new Error("expected tail cursor")
    const open = spyOn(fs, "openSync")
    try {
      const result = expectOk(readTranscript(jsonlSource(path), { mode: "status", cursor: first.next_cursor }))
      expect(open).not.toHaveBeenCalled()
      expect(result.items).toEqual([])
      expect(result.next_cursor).toBeNull()
    } finally {
      open.mockRestore()
    }
  })

  test("cursor pages retain the original window and skipped-line count", () => {
    const path = writeJsonl(makeTempDir(), "skip-window.jsonl", [
      "{bad",
      messageEntry(0),
      messageEntry(1),
      messageEntry(2),
    ])
    const first = expectOk(readTranscript(jsonlSource(path), { tail_items: 60, max_bytes: 1 }))
    const seen = [...first.items]
    expect(first.skipped_lines).toBe(1)
    let cursor = first.next_cursor
    while (cursor !== null) {
      const page = expectOk(readTranscript(jsonlSource(path), { mode: "page", max_bytes: 1, cursor }))
      expect(page.skipped_lines).toBe(1)
      expect(page.total_items).toBe(3)
      seen.unshift(...page.items)
      cursor = page.next_cursor
      expect(seen.length).toBeLessThanOrEqual(3)
    }
    expect(seen.map(idOf)).toEqual(["e0", "e1", "e2"])
  })

  test("a tail cursor goes stale when the file shrinks", () => {
    const path = writeJsonl(makeTempDir(), "shrink.jsonl", [messageEntry(0), messageEntry(1)])
    const first = expectOk(readTranscript(jsonlSource(path), { max_bytes: 1 }))
    if (first.next_cursor === null) throw new Error("expected tail cursor")
    fs.truncateSync(path, 0)
    expect(expectError(readTranscript(jsonlSource(path), { mode: "page", cursor: first.next_cursor })).error.code).toBe(
      "cursor_stale",
    )
  })

  test("a tail cursor goes stale when the file is replaced with identical bytes", () => {
    const dir = makeTempDir()
    const entries = [messageEntry(0), messageEntry(1)]
    const path = writeJsonl(dir, "replace.jsonl", entries)
    const first = expectOk(readTranscript(jsonlSource(path), { max_bytes: 1 }))
    if (first.next_cursor === null) throw new Error("expected tail cursor")
    fs.renameSync(writeJsonl(dir, "replacement.jsonl", entries), path)
    expect(expectError(readTranscript(jsonlSource(path), { mode: "page", cursor: first.next_cursor })).error.code).toBe(
      "cursor_stale",
    )
  })

  test("a tail cursor goes stale when same-size window content changes", () => {
    const dir = makeTempDir()
    const entries = [messageEntry(0), messageEntry(1)]
    const path = writeJsonl(dir, "content.jsonl", entries)
    const first = expectOk(readTranscript(jsonlSource(path), { max_bytes: 1 }))
    if (first.next_cursor === null) throw new Error("expected tail cursor")
    writeJsonl(dir, "content.jsonl", [
      messageEntry(0),
      { ...messageEntry(1), message: { role: "assistant", content: "edit-1" } },
    ])
    expect(expectError(readTranscript(jsonlSource(path), { mode: "page", cursor: first.next_cursor })).error.code).toBe(
      "cursor_stale",
    )
  })

  test("a tail cursor goes stale when a parent branch changes at the same size", () => {
    const dir = makeTempDir()
    const path = writeJsonl(dir, "branch.jsonl", [messageEntry(0), messageEntry(1)])
    const first = expectOk(readTranscript(jsonlSource(path), { max_bytes: 1 }))
    if (first.next_cursor === null) throw new Error("expected tail cursor")
    writeJsonl(dir, "branch.jsonl", [messageEntry(0), { ...messageEntry(1), parentId: "e9" }])
    expect(expectError(readTranscript(jsonlSource(path), { mode: "page", cursor: first.next_cursor })).error.code).toBe(
      "cursor_stale",
    )
  })

  test("a malformed tail cursor is rejected without opening a file", () => {
    const path = writeJsonl(makeTempDir(), "malformed-cursor.jsonl", [messageEntry(0)])
    const open = spyOn(fs, "openSync")
    try {
      const cursor = Buffer.from("t1t:123.abc::2").toString("base64url")
      expect(expectError(readTranscript(jsonlSource(path), { mode: "page", cursor })).error.code).toBe("cursor_invalid")
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })
})

describe("#14951: the session file's message items carry the durable id the paged legs give them", () => {
  // 30 messages of ~300 bytes, with a model change between them (bookkeeping the messages view skips).
  const ENTRIES: Entry[] = Array.from({ length: 30 }, (_, index) => messageEntry(index, "y".repeat(300)))
  ENTRIES.splice(10, 0, { type: "model_change", id: "m1", parentId: "e9", timestamp: "2026-08-23T00:00:09.500Z" })
  const fileOf = () =>
    jsonlSource(writeJsonl(makeTempDir(), "s.jsonl", [sessionHeader(), ...ENTRIES]), { view: "messages" })

  test("#given one session file #when it is read with two budgets #then every message item has its entry's id, the same in both reads, and the ids are the engine projection's own", () => {
    const source = fileOf()
    const wide = expectOk(readTranscript(source, { max_bytes: 4000 }))
    const narrow = expectOk(readTranscript(source, { max_bytes: 1000 }))
    expect(wide.item_ids).toHaveLength(wide.items.length)
    expect(narrow.item_ids?.length).toBeGreaterThan(0)
    expect(wide.item_ids?.slice(-(narrow.item_ids?.length ?? 0))).toEqual([...(narrow.item_ids ?? [])])
    // The paged legs name a message by senpi's projection of the same entries (context-tail.ts): the same ids.
    const tail = contextTail([sessionHeader(), ...ENTRIES] as unknown as JsonObject[], "e29", true, senpiProjector)
    if (tail.kind !== "closed") throw new Error(`expected a closed tail, got ${tail.kind}`)
    expect(tail.tail.messages.map((message) => message.id).slice(-(wide.item_ids?.length ?? 0))).toEqual([
      ...(wide.item_ids ?? []),
    ])
  })

  test("#given a session file #when a page of its tail window is read with the cursor #then the page's items carry their ids too", () => {
    const source = fileOf()
    const first = expectOk(readTranscript(source, { max_bytes: 1000 }))
    expect(first.next_cursor).not.toBeNull()
    const older = expectOk(readTranscript(source, { mode: "page", cursor: first.next_cursor ?? "", max_bytes: 1000 }))
    expect(older.item_ids).toHaveLength(older.items.length)
    expect(older.item_ids?.at(-1)).toBe(`e${Number(first.item_ids?.[0]?.slice(1, -2)) - 1}:0`)
  })

  test("#given a session file #when it is read after an id, after the newest, and after an id it does not hold #then the newer messages oldest first, none, and after_not_found", () => {
    const source = fileOf()
    const after = expectOk(readTranscript(source, { after: "e25:0", max_bytes: 100_000 }))
    expect(after.item_ids).toEqual(["e26:0", "e27:0", "e28:0", "e29:0"])
    expect(after.items.map((item) => (item as { content?: unknown }).content)).toEqual(
      [26, 27, 28, 29].map((index) => `item-${index}${"y".repeat(300)}`),
    )
    expect(after.truncated).toBe(false)
    expect(after.next_cursor).toBeNull()
    const small = expectOk(readTranscript(source, { after: "e25:0", max_bytes: 700 }))
    expect(small.item_ids).toEqual(["e26:0", "e27:0"])
    expect(small.truncated).toBe(true)
    expect(small.next_cursor).toBeNull()
    expect(expectOk(readTranscript(source, { after: "e29:0" })).items).toEqual([])
    expect(readTranscript(source, { after: "m1:0" })).toEqual({ kind: "after_not_found" })
  })
})

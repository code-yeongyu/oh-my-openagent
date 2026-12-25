// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  acquireLoopLock,
  acquireLoopLockAsync,
  appendJsonlFirstCloseWins,
  atomicWriteJson,
  atomicWriteJsonAsync,
  dedupeFirstCloseWins,
  DORI_SDK_ERROR_KINDS,
  DoriSdkError,
  isStaleLoopLockHolder,
  readJsonSafe,
  readJsonSafeAsync,
  readJsonlFirstCloseWins,
  writeJsonSafe,
  type DoriSdkErrorKind,
  type LoopLockHolder,
} from "../src/kernel/dori-helpers.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function capture(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

describe("DoriSdkError dialect", () => {
  test("#given every kind #when constructed #then hint is non-empty and retryable defaults per kind", () => {
    const expectedRetryable: Record<DoriSdkErrorKind, boolean> = {
      usage: false,
      not_found: false,
      busy: true,
      wrong_state: false,
      outcome_unknown: false,
    }
    for (const kind of DORI_SDK_ERROR_KINDS) {
      const err = new DoriSdkError(kind, `${kind} happened`)
      expect(err).toBeInstanceOf(Error)
      expect(err.name).toBe("DoriSdkError")
      expect(err.kind).toBe(kind)
      expect(err.message).toBe(`${kind} happened`)
      expect(err.hint.trim()).not.toBe("")
      expect(err.retryable).toBe(expectedRetryable[kind])
      expect(err.code).toBe(kind)
    }
  })

  test("#given no message and a blank hint #when constructed #then both fall back to non-empty defaults", () => {
    const err = new DoriSdkError("not_found", undefined, { hint: "   " })
    expect(err.message.trim()).not.toBe("")
    expect(err.hint.trim()).not.toBe("")
  })

  test("#given explicit options #when constructed #then hint, retryable, code, and details are preserved", () => {
    const err = new DoriSdkError("wrong_state", "lane is closed", {
      hint: "Reopen the lane first.",
      retryable: true,
      code: "lane_closed",
      details: { lane: "a-1" },
    })
    expect(err.hint).toBe("Reopen the lane first.")
    expect(err.retryable).toBe(true)
    expect(err.code).toBe("lane_closed")
    expect(err.details).toEqual({ lane: "a-1" })
  })

  test("#given an error with details #when toJSON runs #then the shape carries kind, code, message, hint, retryable, details", () => {
    const err = new DoriSdkError("busy", "held", { details: { pid: 42 } })
    expect(err.toJSON()).toEqual({
      kind: "busy",
      code: "busy",
      message: "held",
      hint: err.hint,
      retryable: true,
      details: { pid: 42 },
    })
    expect(JSON.parse(JSON.stringify(err)) as unknown).toEqual(err.toJSON())
  })

  test("#given an error without details #when toJSON runs #then details is absent", () => {
    const err = new DoriSdkError("usage", "bad args")
    expect(err.toJSON()).toEqual({
      kind: "usage",
      code: "usage",
      message: "bad args",
      hint: err.hint,
      retryable: false,
    })
    expect("details" in err.toJSON()).toBe(false)
  })
})

describe("atomicWriteJson and readJsonSafe", () => {
  test("#given a nested target path #when atomicWriteJson runs #then directories are created and the value round-trips", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "deep", "nested", "state.json")
    atomicWriteJson(path, { lane: "a-1", steps: [1, 2], done: false })
    expect(readJsonSafe(path)).toEqual({ lane: "a-1", steps: [1, 2], done: false })
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true)
  })

  test("#given an existing file #when atomicWriteJson runs twice #then the second value replaces the first and no temp files remain", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "state.json")
    atomicWriteJson(path, { version: 1 })
    atomicWriteJson(path, { version: 2 })
    expect(readJsonSafe(path)).toEqual({ version: 2 })
    expect(readdirSync(dir).filter((name) => name.includes(".tmp-"))).toEqual([])
  })

  test("#given mode 0o600 #when atomicWriteJson runs #then the file mode is 0600 on this platform", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "secret.json")
    atomicWriteJson(path, { tokenRef: "env:TOKEN" }, { mode: 0o600 })
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }
    expect(readJsonSafe(path)).toEqual({ tokenRef: "env:TOKEN" })
  })

  test("#given a circular value #when atomicWriteJson runs #then it refuses as usage and preserves the existing file", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "state.json")
    atomicWriteJson(path, { version: 1 })
    const circular: Record<string, unknown> = {}
    circular["self"] = circular
    const err = capture(() => atomicWriteJson(path, circular))
    expect(err).toBeInstanceOf(DoriSdkError)
    expect((err as DoriSdkError).kind).toBe("usage")
    expect((err as DoriSdkError).hint.trim()).not.toBe("")
    expect(readJsonSafe(path)).toEqual({ version: 1 })
    expect(readdirSync(dir).filter((name) => name.includes(".tmp-"))).toEqual([])
  })

  test("#given a shared but non-circular reference #when atomicWriteJson runs #then it serializes like JSON.stringify", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "shared.json")
    const shared = { n: 1 }
    atomicWriteJson(path, { a: shared, b: shared })
    expect(readJsonSafe(path)).toEqual({ a: { n: 1 }, b: { n: 1 } })
  })

  test("#given missing, corrupt, and empty files #when readJsonSafe runs #then each returns undefined", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const missing = join(dir, "missing.json")
    const corrupt = join(dir, "corrupt.json")
    const empty = join(dir, "empty.json")
    writeFileSync(corrupt, "{not json", "utf8")
    writeFileSync(empty, "", "utf8")
    expect(readJsonSafe(missing)).toBeUndefined()
    expect(readJsonSafe(corrupt)).toBeUndefined()
    expect(readJsonSafe(empty)).toBeUndefined()
  })

  test("#given writeJsonSafe #when the value is valid then circular #then true then false with the file preserved", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "state.json")
    expect(writeJsonSafe(path, { ok: true })).toBe(true)
    const circular: Record<string, unknown> = {}
    circular["self"] = circular
    expect(writeJsonSafe(path, circular)).toBe(false)
    expect(readJsonSafe(path)).toEqual({ ok: true })
  })

  test("#given the async wrappers #when awaited #then write and read round-trip", async () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "async.json")
    await atomicWriteJsonAsync(path, { async: true }, { mode: 0o600 })
    expect(await readJsonSafeAsync(path)).toEqual({ async: true })
  })
})

describe("appendJsonlFirstCloseWins", () => {
  test("#given a new key then the same key again #when appended #then the second append is refused and the first record wins", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "log.jsonl")
    const first = appendJsonlFirstCloseWins(path, { id: "step-1", status: "closed", note: "first" }, "id")
    const second = appendJsonlFirstCloseWins(path, { id: "step-1", status: "closed", note: "second" }, "id")
    expect(first.appended).toBe(true)
    expect(second.appended).toBe(false)
    expect(second.existing).toEqual({ id: "step-1", status: "closed", note: "first" })
    expect(readJsonlFirstCloseWins(path, "id")).toEqual([{ id: "step-1", status: "closed", note: "first" }])
  })

  test("#given distinct keys #when appended #then both records are stored in order", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "log.jsonl")
    appendJsonlFirstCloseWins(path, { id: "a", n: 1 }, { keyField: "id" })
    appendJsonlFirstCloseWins(path, { id: "b", n: 2 }, { keyField: "id" })
    expect(readJsonlFirstCloseWins(path, "id")).toEqual([
      { id: "a", n: 1 },
      { id: "b", n: 2 },
    ])
  })

  test("#given raw duplicate lines and a corrupt line #when read on disk #then duplicates drop first-wins and corrupt lines are skipped", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "log.jsonl")
    writeFileSync(
      path,
      [
        JSON.stringify({ id: "a", note: "first" }),
        "{corrupt",
        JSON.stringify({ id: "a", note: "duplicate" }),
        "",
        JSON.stringify({ id: "b", note: "other" }),
      ].join("\n") + "\n",
      "utf8",
    )
    expect(readJsonlFirstCloseWins(path, "id")).toEqual([
      { id: "a", note: "first" },
      { id: "b", note: "other" },
    ])
  })

  test("#given a missing JSONL file #when read #then an empty array is returned", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    expect(readJsonlFirstCloseWins(join(dir, "missing.jsonl"), "id")).toEqual([])
  })

  test("#given no keyField #when the same record is appended twice #then both appends land (no dedupe without a key)", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "log.jsonl")
    expect(appendJsonlFirstCloseWins(path, { n: 1 }).appended).toBe(true)
    expect(appendJsonlFirstCloseWins(path, { n: 1 }).appended).toBe(true)
    expect(readJsonlFirstCloseWins(path)).toEqual([{ n: 1 }, { n: 1 }])
  })

  test("#given a record missing the key field #when appended twice #then both appends land", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "log.jsonl")
    expect(appendJsonlFirstCloseWins(path, { other: 1 }, "id").appended).toBe(true)
    expect(appendJsonlFirstCloseWins(path, { other: 1 }, "id").appended).toBe(true)
    expect(readJsonlFirstCloseWins(path, "id")).toEqual([{ other: 1 }, { other: 1 }])
  })

  test("#given a file without a trailing newline #when appended #then the previous line is not corrupted", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "log.jsonl")
    writeFileSync(path, JSON.stringify({ id: "a", n: 1 }), "utf8")
    appendJsonlFirstCloseWins(path, { id: "b", n: 2 }, "id")
    expect(readJsonlFirstCloseWins(path, "id")).toEqual([
      { id: "a", n: 1 },
      { id: "b", n: 2 },
    ])
  })

  test("#given a circular record #when appended #then it refuses as usage and nothing is written", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const path = join(dir, "log.jsonl")
    const circular: Record<string, unknown> = { id: "x" }
    circular["self"] = circular
    const err = capture(() => appendJsonlFirstCloseWins(path, circular, "id"))
    expect(err).toBeInstanceOf(DoriSdkError)
    expect((err as DoriSdkError).kind).toBe("usage")
    expect(readJsonlFirstCloseWins(path, "id")).toEqual([])
  })

  test("#given records in memory #when dedupeFirstCloseWins runs #then the first record per key is kept in order", () => {
    const records = [
      { id: "a", n: 1 },
      { id: "b", n: 2 },
      { id: "a", n: 3 },
      { n: 4 },
      { n: 4 },
    ]
    expect(dedupeFirstCloseWins(records, "id")).toEqual([
      { id: "a", n: 1 },
      { id: "b", n: 2 },
      { n: 4 },
      { n: 4 },
    ])
    expect(dedupeFirstCloseWins(records)).toEqual(records)
  })
})

describe("acquireLoopLock", () => {
  test("#given fake now, pid, and hostname #when acquired #then the holder is recorded in memory and on disk, and release removes it", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const lockPath = join(dir, "nested", "loop.lock")
    const lock = acquireLoopLock(lockPath, { staleMs: 60_000, now: () => 1_700_000_000_000, pid: 4242, hostname: "test-host" })
    expect(lock.holder.pid).toBe(4242)
    expect(lock.holder.hostname).toBe("test-host")
    expect(lock.holder.acquiredAt).toBe(1_700_000_000_000)
    expect(lock.holder.token.trim()).not.toBe("")
    expect(lock.lockPath).toBe(lockPath)
    const onDisk = readJsonSafe<LoopLockHolder>(lockPath)
    expect(onDisk?.pid).toBe(4242)
    expect(onDisk?.hostname).toBe("test-host")
    expect(onDisk?.acquiredAt).toBe(1_700_000_000_000)
    expect(lock.release()).toBe(true)
    expect(readJsonSafe(lockPath)).toBeUndefined()
    expect(lock.release()).toBe(false)
  })

  test("#given a held lock #when a second acquire runs at the same time #then it refuses busy naming the holder", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const lockPath = join(dir, "loop.lock")
    const now = () => 1_700_000_000_000
    const first = acquireLoopLock(lockPath, { staleMs: 60_000, now, pid: 1111, hostname: "holder-host" })
    const err = capture(() =>
      acquireLoopLock(lockPath, { staleMs: 60_000, now, pid: 2222, hostname: "other-host" }),
    )
    expect(err).toBeInstanceOf(DoriSdkError)
    const sdkErr = err as DoriSdkError
    expect(sdkErr.kind).toBe("busy")
    expect(sdkErr.retryable).toBe(true)
    expect(sdkErr.hint.trim()).not.toBe("")
    expect(sdkErr.message).toContain("1111")
    expect(sdkErr.message).toContain("holder-host")
    const details = sdkErr.details as { holder: LoopLockHolder }
    expect(details.holder.pid).toBe(1111)
    expect(first.release()).toBe(true)
  })

  test("#given a held lock #when the same pid acquires again #then it still refuses busy", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const lockPath = join(dir, "loop.lock")
    const now = () => 5_000
    const first = acquireLoopLock(lockPath, { staleMs: 60_000, now, pid: 777, hostname: "same-host" })
    const err = capture(() => acquireLoopLock(lockPath, { staleMs: 60_000, now, pid: 777, hostname: "same-host" }))
    expect(err).toBeInstanceOf(DoriSdkError)
    expect((err as DoriSdkError).kind).toBe("busy")
    expect(first.release()).toBe(true)
    const again = acquireLoopLock(lockPath, { staleMs: 60_000, now, pid: 777, hostname: "same-host" })
    expect(again.holder.pid).toBe(777)
    expect(again.release()).toBe(true)
  })

  test("#given a holder at exactly staleMs old #when acquire runs #then it refuses, and one millisecond later it takes over", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const lockPath = join(dir, "loop.lock")
    const staleMs = 10_000
    const first = acquireLoopLock(lockPath, { staleMs, now: () => 100_000, pid: 1111, hostname: "old-host" })
    const atBoundary = capture(() =>
      acquireLoopLock(lockPath, { staleMs, now: () => 100_000 + staleMs, pid: 2222, hostname: "new-host" }),
    )
    expect(atBoundary).toBeInstanceOf(DoriSdkError)
    expect((atBoundary as DoriSdkError).kind).toBe("busy")

    const takeover = acquireLoopLock(lockPath, {
      staleMs,
      now: () => 100_000 + staleMs + 1,
      pid: 2222,
      hostname: "new-host",
    })
    expect(takeover.holder.pid).toBe(2222)
    expect(takeover.holder.hostname).toBe("new-host")
    expect(readJsonSafe<LoopLockHolder>(lockPath)?.pid).toBe(2222)

    // The former holder must not delete the new owner's lock.
    expect(first.release()).toBe(false)
    expect(readJsonSafe<LoopLockHolder>(lockPath)?.pid).toBe(2222)
    expect(takeover.release()).toBe(true)
  })

  test("#given a corrupt lock file #when acquire runs #then the corrupt holder is taken over", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const lockPath = join(dir, "loop.lock")
    writeFileSync(lockPath, "not json at all", "utf8")
    const lock = acquireLoopLock(lockPath, { staleMs: 60_000, now: () => 42_000, pid: 99, hostname: "rescuer" })
    expect(lock.holder.pid).toBe(99)
    expect(lock.release()).toBe(true)
  })

  test("#given invalid staleMs values #when acquire runs #then it refuses as usage", () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const lockPath = join(dir, "loop.lock")
    for (const staleMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const err = capture(() => acquireLoopLock(lockPath, { staleMs, now: () => 1, pid: 1, hostname: "h" }))
      expect(err).toBeInstanceOf(DoriSdkError)
      expect((err as DoriSdkError).kind).toBe("usage")
      expect((err as DoriSdkError).hint.trim()).not.toBe("")
    }
  })

  test("#given holder timestamps #when isStaleLoopLockHolder runs #then only strictly-older-than-staleMs is stale", () => {
    const holder: LoopLockHolder = { pid: 1, hostname: "h", acquiredAt: 1_000, token: "t" }
    expect(isStaleLoopLockHolder(holder, 1_000, 5_000)).toBe(false)
    expect(isStaleLoopLockHolder(holder, 6_000, 5_000)).toBe(false)
    expect(isStaleLoopLockHolder(holder, 6_001, 5_000)).toBe(true)
  })

  test("#given the async wrapper #when awaited #then the lock is taken and released", async () => {
    const dir = makeTempDir("omo-dori-helpers-")
    const lockPath = join(dir, "loop.lock")
    const lock = await acquireLoopLockAsync(lockPath, { staleMs: 1_000, now: () => 7_000, pid: 5, hostname: "async-host" })
    expect(lock.holder.hostname).toBe("async-host")
    expect(lock.release()).toBe(true)
  })
})

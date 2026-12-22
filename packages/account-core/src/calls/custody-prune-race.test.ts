import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs"
import { userInfo } from "node:os"
import { dirname } from "node:path"
import type { OwnerOnlyEntry } from "@oh-my-opencode/device-service-core/owner-only"
import { temporaryHome } from "../test-support"
import { type CustodyRecord, custodyLog, custodyLogPath } from "./custody-log"

const ACCOUNT = `${process.env["USERDOMAIN"] ?? ""}\\${userInfo().username}`
const GENERIC_READ = 0x80000000
const FILE_SHARE_READ_WRITE = 0x3
const OPEN_EXISTING = 3
const FILE_ATTRIBUTE_NORMAL = 0x80
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn

type Win32HandleApi = {
  readonly openNoDeleteShare: (path: string) => bigint
  readonly close: (handle: bigint) => void
}

async function loadWin32HandleApi(): Promise<Win32HandleApi | undefined> {
  if (process.platform !== "win32") return undefined
  const ffi = await import("bun:ffi")
  const kernel = ffi.dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  }).symbols
  return {
    openNoDeleteShare: (path: string) => {
      const wide = Buffer.from(`${path}\0`, "utf16le")
      const handle = BigInt(
        kernel.CreateFileW(wide, GENERIC_READ, FILE_SHARE_READ_WRITE, null, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, null),
      )
      if (handle === 0n || handle === INVALID_HANDLE_VALUE) {
        throw new Error(`CreateFileW failed for ${path}`)
      }
      return handle
    },
    close: (handle: bigint) => {
      kernel.CloseHandle(handle)
    },
  }
}

const closedLongAgo = (operation_id: string): readonly string[] => [
  JSON.stringify({
    id: `r-${operation_id}`,
    at: "2020-01-01T00:00:00.000Z",
    operation_id,
    principal: { kind: "session", id: "01-session" },
    capability: "account.store.enable",
    destination: "store",
    phase: "started",
  }),
  JSON.stringify({
    id: `t-${operation_id}`,
    at: "2020-01-01T00:00:00.000Z",
    operation_id,
    principal: { kind: "session", id: "01-session" },
    capability: "account.store.enable",
    destination: "store",
    phase: "terminal",
    outcome: "ok",
  }),
]

const readRecords = (home: string): CustodyRecord[] =>
  readFileSync(custodyLogPath(home), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line)
        return typeof value === "object" && value !== null && !Array.isArray(value) ? [value as CustodyRecord] : []
      } catch {
        return []
      }
    })

const hasStagingFile = (dir: string): boolean => readdirSync(dir).some((entry) => entry.endsWith(".tmp"))

function releaseHandleAfterStaging(dir: string, release: () => void): () => Promise<void> {
  let releasing = false
  let pending: Promise<void> | undefined
  const watcher = watch(dir)
  const trigger = () => {
    if (releasing || !hasStagingFile(dir)) return
    releasing = true
    watcher.close()
    // Wait one short child-process round trip so rename(staging, path) executes while the handle is still open.
    pending = Bun.spawn(["cmd", "/c", "exit", "0"]).exited.then(
      () => release(),
      () => release(),
    )
  }
  watcher.on("change", trigger)
  return async () => {
    watcher.close()
    release()
    await pending
  }
}

describe("the custody log's concurrent prune on Windows (#16623)", () => {
  // #16623: on Windows NTFS, a brief reader or security-descriptor handle without FILE_SHARE_DELETE on custody.jsonl
  // makes rename(staging, path) fail with EPERM/EACCES/EBUSY. Holding a real Win32 handle until the staging file
  // appears reproduces the exact expired-record survival without a fake filesystem.
  test("#given an expired record, twenty concurrent callers and a brief non-delete-sharing handle #then every record is written and the expired record is pruned", async () => {
    const win32 = await loadWin32HandleApi()
    const home = await temporaryHome()
    const logPath = custodyLogPath(home)
    const dir = dirname(logPath)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      logPath,
      closedLongAgo("op-expired")
        .map((row) => `${row}\n`)
        .join(""),
      { mode: 0o600 },
    )

    let handle = win32 === undefined ? undefined : win32.openNoDeleteShare(logPath)
    const closeOnce = () => {
      if (handle === undefined || win32 === undefined) return
      const current = handle
      handle = undefined
      win32.close(current)
    }
    const teardown = handle === undefined ? async () => undefined : releaseHandleAfterStaging(dir, closeOnce)

    let calls: readonly { readonly id: string; readonly started: boolean; readonly terminal: boolean }[]
    try {
      calls = await Promise.all(
        Array.from({ length: 20 }, async (_, index) => {
          const operation = await custodyLog({ home, principal: { kind: "script", id: String(index) } }).begin(
            "account.signOut",
          )
          return { id: String(index), started: operation.recorded, terminal: await operation.end("ok") }
        }),
      )
    } finally {
      await teardown()
    }

    const all = readRecords(home)
    const present = (id: string, phase: CustodyRecord["phase"]) =>
      all.some((record) => record.principal.id === id && record.phase === phase)
    const failures = (phase: CustodyRecord["phase"]) => ({
      unwritten: calls.filter((call) => !call[phase]).map((call) => call.id),
      lostAfterWrite: calls.filter((call) => call[phase] && !present(call.id, phase)).map((call) => call.id),
    })

    expect({
      expired: all.some((record) => record.operation_id === "op-expired"),
      started: failures("started"),
      terminal: failures("terminal"),
    }).toEqual({
      expired: false,
      started: { unwritten: [], lostAfterWrite: [] },
      terminal: { unwritten: [], lostAfterWrite: [] },
    })
  })

  test("#given twenty concurrent callers on a fresh home #then the owner-only pass runs once and before recovery takes the lock", async () => {
    const home = await temporaryHome()
    const logPath = custodyLogPath(home)
    const lockPath = `${logPath}.lock`
    mkdirSync(dirname(logPath), { recursive: true })
    writeFileSync(
      logPath,
      closedLongAgo("op-expired")
        .map((row) => `${row}\n`)
        .join(""),
      { mode: 0o600 },
    )

    let passCount = 0
    let sawLock = 0
    const pass = async (_entries: readonly OwnerOnlyEntry[]) => {
      passCount++
      if (existsSync(lockPath)) sawLock++
      return { sid: "S-1-5-21-1-2-3-1001", account: ACCOUNT }
    }

    const calls = await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const operation = await custodyLog({
          home,
          principal: { kind: "script", id: String(index) },
          ownerOnly: { pass, account: () => ACCOUNT },
        }).begin("account.signOut")
        return { id: String(index), started: operation.recorded, terminal: await operation.end("ok") }
      }),
    )

    const all = readRecords(home)
    expect({
      passCount,
      sawLock,
      expired: all.some((record) => record.operation_id === "op-expired"),
      unwrittenStarted: calls.filter((call) => !call.started).length,
      unwrittenTerminal: calls.filter((call) => !call.terminal).length,
    }).toEqual({
      passCount: 1,
      sawLock: 0,
      expired: false,
      unwrittenStarted: 0,
      unwrittenTerminal: 0,
    })
  })
})

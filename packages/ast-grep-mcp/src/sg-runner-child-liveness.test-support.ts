import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

const WINDOWS_STILL_ACTIVE = 259
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

export interface RecordedChild {
  readonly pid: number
  readonly creationTime: bigint | null
}

export type RecordedChildLookup =
  | { readonly kind: "recorded"; readonly child: RecordedChild }
  | { readonly kind: "not_started"; readonly reason: "absent" | "empty" | "non_numeric" }

interface Kernel32Liveness {
  readonly OpenProcess: (access: number, inherit: number, pid: number) => unknown
  readonly GetExitCodeProcess: (handle: unknown, outCode: Uint32Array) => number
  readonly GetProcessTimes: (
    handle: unknown,
    creation: BigUint64Array,
    exit: BigUint64Array,
    kernel: BigUint64Array,
    user: BigUint64Array,
  ) => number
  readonly CloseHandle: (handle: unknown) => number
}

let cachedKernel32: Kernel32Liveness | null | undefined

function isOpenHandle(handle: unknown): boolean {
  return handle !== null && handle !== undefined && handle !== 0 && handle !== 0n
}

function loadKernel32(): Kernel32Liveness | null {
  if (process.platform !== "win32") return null
  if (cachedKernel32 !== undefined) return cachedKernel32
  try {
    const ffi = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi")
    const lib = ffi.dlopen("kernel32.dll", {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      GetExitCodeProcess: { args: ["ptr", "ptr"], returns: "i32" },
      GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    })
    cachedKernel32 = lib.symbols as unknown as Kernel32Liveness
  } catch (error) {
    if (!(error instanceof Error)) throw error
    cachedKernel32 = null
  }
  return cachedKernel32
}

export function parseRecordedChild(raw: string): RecordedChildLookup {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { kind: "not_started", reason: "empty" }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: "not_started", reason: "non_numeric" }
    throw error
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "not_started", reason: "non_numeric" }
  }
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(parsed))
  const pid = record["pid"]
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return { kind: "not_started", reason: "non_numeric" }
  }
  const rawCreation = record["creationTime"]
  if (rawCreation === null || rawCreation === undefined) {
    return { kind: "recorded", child: { pid, creationTime: null } }
  }
  if (typeof rawCreation !== "string" || !/^[1-9]\d*$/.test(rawCreation)) {
    return { kind: "not_started", reason: "non_numeric" }
  }
  return { kind: "recorded", child: { pid, creationTime: BigInt(rawCreation) } }
}

export function readRecordedChild(markerPath: string): RecordedChildLookup {
  const pidPath = `${markerPath}.pid`
  try {
    return parseRecordedChild(readFileSync(pidPath, "utf8"))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { kind: "not_started", reason: "absent" }
    }
    if (error instanceof Error) {
      return { kind: "not_started", reason: "non_numeric" }
    }
    throw error
  }
}

export function readWindowsProcessCreationTime(pid: number): bigint | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const api = loadKernel32()
  if (api === null) return null
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (!isOpenHandle(handle)) return null
  try {
    const creation = new BigUint64Array(1)
    const exit = new BigUint64Array(1)
    const kernel = new BigUint64Array(1)
    const user = new BigUint64Array(1)
    if (api.GetProcessTimes(handle, creation, exit, kernel, user) === 0) return null
    const value = creation[0] ?? 0n
    return value > 0n ? value : null
  } finally {
    api.CloseHandle(handle)
  }
}

export function openWindowsProcessQueryHandle(pid: number): { readonly close: () => void } | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const api = loadKernel32()
  if (api === null) return null
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (!isOpenHandle(handle)) return null
  let closed = false
  return {
    close: () => {
      if (closed) return
      closed = true
      api.CloseHandle(handle)
    },
  }
}

export function isRecordedChildAlive(child: RecordedChild): boolean {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
    throw new RangeError(`Expected a positive safe integer pid, received ${child.pid}`)
  }
  if (process.platform === "win32") {
    const api = loadKernel32()
    if (api === null) {
      throw new Error("kernel32.dll process liveness API is unavailable on Windows")
    }
    const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, child.pid)
    if (!isOpenHandle(handle)) return false
    try {
      const creation = new BigUint64Array(1)
      const exit = new BigUint64Array(1)
      const kernel = new BigUint64Array(1)
      const user = new BigUint64Array(1)
      const hasTimes = api.GetProcessTimes(handle, creation, exit, kernel, user) !== 0
      if (hasTimes) {
        if (child.creationTime !== null && creation[0] !== child.creationTime) return false
        if ((exit[0] ?? 0n) !== 0n) return false
      }
      const exitCode = new Uint32Array(1)
      if (api.GetExitCodeProcess(handle, exitCode) !== 0) {
        return exitCode[0] === WINDOWS_STILL_ACTIVE
      }
      return true
    } finally {
      api.CloseHandle(handle)
    }
  }
  try {
    process.kill(child.pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return false
      if (error.code === "EPERM") return true
    }
    throw error
  }
}

export function fixtureWritePidSnippet(): string {
  return `const currentCreationTime = () => {
  if (process.platform !== "win32") return null;
  try {
    const ffi = require("bun:ffi");
    const lib = ffi.dlopen("kernel32.dll", {
      GetCurrentProcess: { args: [], returns: "ptr" },
      GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    });
    const c = new BigUint64Array(1);
    const e = new BigUint64Array(1);
    const k = new BigUint64Array(1);
    const u = new BigUint64Array(1);
    if (lib.symbols.GetProcessTimes(lib.symbols.GetCurrentProcess(), c, e, k, u) === 0) return null;
    return c[0] > 0n ? c[0].toString() : null;
  } catch {
    return null;
  }
};
const writePidAtomically = (marker) => {
  const tmpPath = marker + ".pid.tmp";
  const finalPath = marker + ".pid";
  fs.writeFileSync(tmpPath, JSON.stringify({ pid: process.pid, creationTime: currentCreationTime() }));
  fs.renameSync(tmpPath, finalPath);
};`
}

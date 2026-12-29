import { readFileSync } from "node:fs"

/**
 * When `pid`'s process started, as an opaque token compared only against tokens this same probe produced on
 * this machine, or null when it cannot be read. Synchronous because the owner registry is, and it never starts
 * a process: it runs on the engine's main thread, where a `ps` stuck in `posix_spawn` froze the whole event loop
 * (code-yeongyu/oh-my-openagent#16191).
 *
 * Linux: field 22 of `/proc/<pid>/stat` (clock ticks since boot), a file read.
 * macOS: `pbi_start_tvsec` from libproc `proc_pidinfo(PROC_PIDTBSDINFO)`, one syscall through bun:ffi, bound by
 * `prepareProcessStartTime()` before the recorder is built. Unbound (no bun:ffi), or for a pid libproc cannot
 * read, the answer is null. Windows and other platforms: null.
 * A null start time is ambiguous, and the liveness check counts a live pid with a matching entry as alive then.
 */
export function readProcessStartTime(pid: number, platform: typeof process.platform = process.platform): string | null {
  if (platform === "linux") return procStatStartTime(pid)
  if (platform === "darwin") return darwinStartTime(pid)
  return null
}

function procStatStartTime(pid: number): string | null {
  let stat: string
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8")
  } catch {
    return null
  }
  // The command name (field 2) is parenthesized and may hold spaces or parens: fields resume after the last ")".
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  const ticks = fields[19]
  return ticks !== undefined && /^\d+$/.test(ticks) ? `proc:${ticks}` : null
}

const PROC_PIDTBSDINFO = 3
/** sizeof(struct proc_bsdinfo) on 64-bit darwin; a short read means the flavor was rejected. */
const PROC_BSDINFO_SIZE = 136
/** Byte offset of `pbi_start_tvsec` inside struct proc_bsdinfo. */
const START_TVSEC_OFFSET = 120

type ProcPidInfo = (pid: number, flavor: number, arg: bigint, buffer: Uint8Array, size: number) => number

let procPidInfo: ProcPidInfo | null = null
let binding: Promise<void> | undefined

/** Binds libproc once on macOS; a no-op elsewhere. A failed bind leaves the darwin probe answering null. */
export function prepareProcessStartTime(platform: typeof process.platform = process.platform): Promise<void> {
  if (platform !== "darwin") return Promise.resolve()
  binding ??= import("bun:ffi").then(
    ({ dlopen, FFIType }) => {
      try {
        const library = dlopen("/usr/lib/libSystem.B.dylib", {
          proc_pidinfo: {
            args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
            returns: FFIType.i32,
          },
        })
        procPidInfo = (target, flavor, arg, buffer, size) =>
          Number(library.symbols.proc_pidinfo(target, flavor, arg, buffer, size))
      } catch {
        procPidInfo = null
      }
    },
    () => undefined,
  )
  return binding
}

function darwinStartTime(pid: number): string | null {
  if (procPidInfo === null || !Number.isSafeInteger(pid) || pid <= 0) return null
  const buffer = new Uint8Array(PROC_BSDINFO_SIZE)
  let written: number
  try {
    written = procPidInfo(pid, PROC_PIDTBSDINFO, 0n, buffer, PROC_BSDINFO_SIZE)
  } catch {
    return null
  }
  if (written !== PROC_BSDINFO_SIZE) return null
  const seconds = new DataView(buffer.buffer).getBigUint64(START_TVSEC_OFFSET, true)
  return seconds > 0n ? `epoch:${seconds}` : null
}
